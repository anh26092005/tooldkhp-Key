package handlers

import (
	"dkhp-backend/config"
	"dkhp-backend/services"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
)

func TestDesktopLicenseValidation(t *testing.T) {
	gin.SetMode(gin.TestMode)
	revoked := false
	portal := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/keys/validate" || r.Method != http.MethodPost {
			t.Errorf("unexpected request: %s %s", r.Method, r.URL.Path)
		}
		var req map[string]string
		_ = json.Unmarshal([]byte(readTestBody(t, r)), &req)
		w.Header().Set("Content-Type", "application/json")
		if revoked {
			_, _ = w.Write([]byte(`{"allowed":false,"revoked":true,"message":"Key đã bị thu hồi"}`))
			return
		}
		if req["key"] == "GOOD-STUDENT" {
			if req["studentId"] == "" {
				_, _ = w.Write([]byte(`{"allowed":false,"message":"Vui lòng nhập MSSV để kích hoạt key"}`))
				return
			}
			if req["studentId"] != "SV001" {
				_, _ = w.Write([]byte(`{"allowed":false,"message":"Key này đã được gắn với MSSV khác, không thể sử dụng cho MSSV này."}`))
				return
			}
			if req["deviceId"] == "" {
				t.Errorf("expected machine deviceId to be forwarded")
			}
			_, _ = w.Write([]byte(`{"allowed":true,"keyType":"regular","binding":"student"}`))
			return
		}
		if req["key"] == "GOOD" {
			_, _ = w.Write([]byte(`{"allowed":true,"keyType":"shared","binding":"shared"}`))
			return
		}
		_, _ = w.Write([]byte(`{"allowed":false,"message":"invalid"}`))
	}))
	defer portal.Close()

	oldURL, oldClient, oldRecheck := config.LicenseServerURL, services.DefaultClient, licenseRecheckEvery
	config.LicenseServerURL, services.DefaultClient = portal.URL, portal.Client()
	t.Cleanup(func() {
		config.LicenseServerURL, services.DefaultClient, licenseRecheckEvery = oldURL, oldClient, oldRecheck
	})

	r := gin.New()
	r.Use(RequireDesktopLicense())
	r.POST("/api/license/validate", PostDesktopLicense)
	r.POST("/api/user/logout", PostLogout)
	r.POST("/api/test-login-check", func(c *gin.Context) {
		var body struct {
			Username string `json:"username"`
			Key      string `json:"key"`
		}
		_ = c.ShouldBindJSON(&body)
		allowed, isRevoked, msg := VerifyDesktopLoginLicense(c, body.Username, body.Key)
		if !allowed {
			c.JSON(http.StatusForbidden, gin.H{"success": false, "licenseRevoked": isRevoked, "message": msg})
			return
		}
		c.JSON(http.StatusOK, gin.H{"success": true})
	})
	r.GET("/api/private", func(c *gin.Context) { c.Status(http.StatusNoContent) })

	request := func(method, path, body string, cookie *http.Cookie) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		if cookie != nil {
			req.AddCookie(cookie)
		}
		r.ServeHTTP(w, req)
		return w
	}

	// 1. Unlicensed request must be blocked with 403
	if got := request("GET", "/api/private", "", nil).Code; got != http.StatusForbidden {
		t.Fatalf("unlicensed status = %d", got)
	}

	// 2. Invalid key must not create a session
	bad := request("POST", "/api/license/validate", `{"key":"BAD"}`, nil)
	if len(bad.Result().Cookies()) != 0 {
		t.Fatal("invalid key created a session")
	}

	// 3. Student-bound key without studentId must fail
	missingStudent := request("POST", "/api/license/validate", `{"key":"GOOD-STUDENT"}`, nil)
	if !strings.Contains(missingStudent.Body.String(), `"allowed":false`) {
		t.Fatalf("expected missing studentId failure, got: %s", missingStudent.Body.String())
	}

	// 4. Student-bound key with matching studentId succeeds and issues session cookie
	goodStudent := request("POST", "/api/license/validate", `{"key":"GOOD-STUDENT","studentId":"SV001"}`, nil)
	studentCookies := goodStudent.Result().Cookies()
	if len(studentCookies) != 1 {
		t.Fatalf("expected license cookie, got %d", len(studentCookies))
	}
	if got := request("GET", "/api/private", "", studentCookies[0]).Code; got != http.StatusNoContent {
		t.Fatalf("licensed status = %d", got)
	}

	// 5. Login with matching MSSV passes, mismatching MSSV is rejected with 403 and clears session
	if got := request("POST", "/api/test-login-check", `{"username":"SV001","key":"GOOD-STUDENT"}`, studentCookies[0]).Code; got != http.StatusOK {
		t.Fatalf("matching student login status = %d", got)
	}
	mismatch := request("POST", "/api/test-login-check", `{"username":"SV999","key":"GOOD-STUDENT"}`, studentCookies[0])
	if mismatch.Code != http.StatusForbidden {
		t.Fatalf("mismatched student login status = %d", mismatch.Code)
	}
	if got := request("GET", "/api/private", "", studentCookies[0]).Code; got != http.StatusForbidden {
		t.Fatalf("expected session cleared after mismatch, got %d", got)
	}

	// 6. Periodic online re-check detects revocation on Cloudflare
	licenseRecheckEvery = 1 * time.Millisecond
	good := request("POST", "/api/license/validate", `{"key":"GOOD"}`, nil)
	cookies := good.Result().Cookies()
	if len(cookies) != 1 {
		t.Fatalf("expected license cookie, got %d", len(cookies))
	}
	time.Sleep(5 * time.Millisecond)
	revoked = true
	rechecked := request("GET", "/api/private", "", cookies[0])
	if rechecked.Code != http.StatusForbidden || !strings.Contains(rechecked.Body.String(), `"licenseRevoked":true`) {
		t.Fatalf("expected revoked status 403, got %d body=%s", rechecked.Code, rechecked.Body.String())
	}

	// 7. Logout clears the desktop license session
	revoked = false
	licenseRecheckEvery = 3 * time.Minute
	good2 := request("POST", "/api/license/validate", `{"key":"GOOD"}`, nil)
	cookies2 := good2.Result().Cookies()
	if got := request("POST", "/api/user/logout", "", cookies2[0]).Code; got != http.StatusOK {
		t.Fatalf("logout status = %d", got)
	}
	if got := request("GET", "/api/private", "", cookies2[0]).Code; got != http.StatusForbidden {
		t.Fatalf("expected session cleared after logout, got %d", got)
	}
}

func readTestBody(t *testing.T, r *http.Request) string {
	t.Helper()
	buf, _ := io.ReadAll(r.Body)
	return string(buf)
}
