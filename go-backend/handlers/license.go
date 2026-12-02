package handlers

import (
	"bytes"
	"context"
	"crypto/rand"
	"dkhp-backend/config"
	"dkhp-backend/services"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
)

type desktopLicenseSession struct {
	mu             sync.Mutex
	Token          string
	Key            string
	StudentID      string
	KeyType        string
	Binding        string
	ExpiresAt      time.Time
	NextCheckAt    time.Time
	LastVerifiedAt time.Time
}

type remoteLicenseResult struct {
	Allowed   bool   `json:"allowed"`
	Revoked   bool   `json:"revoked"`
	KeyType   string `json:"keyType"`
	Binding   string `json:"binding"`
	ExpiresAt string `json:"expiresAt"`
	Message   string `json:"message"`
}

var (
	licenseSessions     sync.Map
	licenseRecheckEvery = 3 * time.Minute
	licenseOfflineGrace = 15 * time.Minute
)

const (
	licenseCookie            = "dkhp_license_session"
	licenseSessionContextKey = "desktop_license_session"
)

func licenseServerBaseURL() (*url.URL, bool) {
	raw := strings.TrimSpace(config.LicenseServerURL)
	if raw == "" {
		return nil, false
	}
	base, err := url.Parse(raw)
	if err != nil || base.Scheme != "https" || base.Host == "" || base.User != nil {
		return nil, false
	}
	return base, true
}

func isDesktopLicenseEnabled() bool {
	return strings.TrimSpace(config.LicenseServerURL) != ""
}

func validateLicenseOnline(ctx context.Context, key, studentID string) (remoteLicenseResult, int, string) {
	base, ok := licenseServerBaseURL()
	if !ok {
		return remoteLicenseResult{}, http.StatusServiceUnavailable, "Địa chỉ máy chủ key chưa được cấu hình hợp lệ"
	}
	base.Path = strings.TrimRight(base.Path, "/") + "/api/keys/validate"
	base.RawQuery = ""

	reqBody := gin.H{
		"key":      strings.TrimSpace(strings.ToUpper(key)),
		"deviceId": getMachineID(),
	}
	if sid := strings.TrimSpace(studentID); sid != "" {
		reqBody["studentId"] = sid
	}
	payload, _ := json.Marshal(reqBody)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, base.String(), bytes.NewReader(payload))
	if err != nil {
		return remoteLicenseResult{}, http.StatusServiceUnavailable, "Không thể tạo yêu cầu xác thực key"
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := services.DefaultClient.Do(req)
	if err != nil {
		return remoteLicenseResult{}, http.StatusServiceUnavailable, "Không thể kết nối máy chủ key Cloudflare"
	}
	defer resp.Body.Close()

	var result remoteLicenseResult
	if resp.StatusCode != http.StatusOK || json.NewDecoder(io.LimitReader(resp.Body, 64<<10)).Decode(&result) != nil {
		return remoteLicenseResult{}, http.StatusServiceUnavailable, "Máy chủ key trả phản hồi không hợp lệ"
	}
	return result, http.StatusOK, ""
}

func computeSessionExpiry(expiresAtISO string) time.Time {
	now := time.Now()
	maxExpiry := now.Add(12 * time.Hour)
	if strings.TrimSpace(expiresAtISO) != "" {
		if parsed, err := time.Parse(time.RFC3339, strings.TrimSpace(expiresAtISO)); err == nil && parsed.Before(maxExpiry) {
			return parsed
		}
	}
	return maxExpiry
}

func resolveSessionBinding(res remoteLicenseResult, studentID string) string {
	if res.Binding != "" {
		return res.Binding
	}
	if res.KeyType == "shared" {
		return "shared"
	}
	if strings.TrimSpace(studentID) != "" {
		return "student"
	}
	return "device"
}

func createDesktopLicenseSession(c *gin.Context, key, studentID string, res remoteLicenseResult) (*desktopLicenseSession, error) {
	var token [32]byte
	if _, err := rand.Read(token[:]); err != nil {
		return nil, err
	}
	now := time.Now()
	expiresAt := computeSessionExpiry(res.ExpiresAt)
	maxAge := int(time.Until(expiresAt).Seconds())
	if maxAge < 60 {
		maxAge = 60
	}
	value := hex.EncodeToString(token[:])
	sess := &desktopLicenseSession{
		Token:          value,
		Key:            strings.TrimSpace(strings.ToUpper(key)),
		StudentID:      strings.TrimSpace(studentID),
		KeyType:        res.KeyType,
		Binding:        resolveSessionBinding(res, studentID),
		ExpiresAt:      expiresAt,
		NextCheckAt:    now.Add(licenseRecheckEvery),
		LastVerifiedAt: now,
	}
	licenseSessions.Store(value, sess)
	c.SetSameSite(http.SameSiteStrictMode)
	c.SetCookie(licenseCookie, value, maxAge, "/", "", false, true)
	c.Set(licenseSessionContextKey, sess)
	return sess, nil
}

// ClearDesktopLicenseSession xóa phiên kích hoạt key hiện tại trên .exe (khi logout hoặc bị thu hồi).
func ClearDesktopLicenseSession(c *gin.Context) {
	if token, err := c.Cookie(licenseCookie); err == nil && token != "" {
		licenseSessions.Delete(token)
		c.SetSameSite(http.SameSiteStrictMode)
		c.SetCookie(licenseCookie, "", -1, "/", "", false, true)
	}
}

func GetLicenseConfig(c *gin.Context) {
	c.JSON(http.StatusOK, gin.H{"required": isDesktopLicenseEnabled()})
}

// PostDesktopLicense validates against the same Cloudflare Worker API used by the admin panel.
func PostDesktopLicense(c *gin.Context) {
	if !isDesktopLicenseEnabled() {
		c.JSON(http.StatusOK, gin.H{"allowed": true})
		return
	}
	var input struct {
		Key       string `json:"key"`
		StudentID string `json:"studentId"`
	}
	if c.ShouldBindJSON(&input) != nil || strings.TrimSpace(input.Key) == "" {
		c.JSON(http.StatusBadRequest, gin.H{"allowed": false, "message": "Vui lòng nhập mã key"})
		return
	}
	result, statusCode, errMsg := validateLicenseOnline(c.Request.Context(), input.Key, input.StudentID)
	if errMsg != "" {
		c.JSON(statusCode, gin.H{"allowed": false, "message": errMsg})
		return
	}
	if !result.Allowed {
		ClearDesktopLicenseSession(c)
		c.JSON(http.StatusOK, gin.H{
			"allowed": false,
			"revoked": result.Revoked,
			"message": result.Message,
		})
		return
	}
	if oldToken, err := c.Cookie(licenseCookie); err == nil && oldToken != "" {
		licenseSessions.Delete(oldToken)
	}
	if _, err := createDesktopLicenseSession(c, input.Key, input.StudentID, result); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"allowed": false, "message": "Không thể tạo phiên kích hoạt"})
		return
	}
	c.JSON(http.StatusOK, gin.H{
		"allowed":   true,
		"keyType":   result.KeyType,
		"binding":   resolveSessionBinding(result, input.StudentID),
		"expiresAt": result.ExpiresAt,
		"message":   result.Message,
	})
}

// VerifyDesktopLoginLicense ensures the Portal login username matches the activated license key.
func VerifyDesktopLoginLicense(c *gin.Context, username, requestKey string) (bool, bool, string) {
	if !isDesktopLicenseEnabled() {
		return true, false, ""
	}
	rawSess, exists := c.Get(licenseSessionContextKey)
	if !exists {
		return false, false, "Vui lòng kích hoạt key trước khi đăng nhập"
	}
	sess, ok := rawSess.(*desktopLicenseSession)
	if !ok || sess == nil {
		return false, false, "Vui lòng kích hoạt key trước khi đăng nhập"
	}

	sess.mu.Lock()
	sessKey := sess.Key
	sessStudent := sess.StudentID
	sessBinding := sess.Binding
	sess.mu.Unlock()

	trimmedUser := strings.TrimSpace(username)
	trimmedKey := strings.TrimSpace(strings.ToUpper(requestKey))
	effectiveKey := sessKey
	if trimmedKey != "" {
		effectiveKey = trimmedKey
	}

	needReverify := false
	if effectiveKey != sessKey {
		needReverify = true
	} else if sessBinding == "student" && !strings.EqualFold(sessStudent, trimmedUser) {
		needReverify = true
	}

	if !needReverify {
		return true, false, ""
	}

	result, _, errMsg := validateLicenseOnline(c.Request.Context(), effectiveKey, trimmedUser)
	if errMsg != "" {
		return false, false, errMsg
	}
	if !result.Allowed {
		ClearDesktopLicenseSession(c)
		msg := result.Message
		if msg == "" {
			msg = "Key không hợp lệ hoặc không khớp MSSV"
		}
		return false, result.Revoked, msg
	}

	// Update active session to reflect the verified key & studentId
	now := time.Now()
	sess.mu.Lock()
	sess.Key = effectiveKey
	sess.StudentID = trimmedUser
	sess.KeyType = result.KeyType
	sess.Binding = resolveSessionBinding(result, trimmedUser)
	sess.ExpiresAt = computeSessionExpiry(result.ExpiresAt)
	sess.NextCheckAt = now.Add(licenseRecheckEvery)
	sess.LastVerifiedAt = now
	sess.mu.Unlock()
	return true, false, ""
}

func RequireDesktopLicense() gin.HandlerFunc {
	return func(c *gin.Context) {
		if !isDesktopLicenseEnabled() || c.Request.Method == http.MethodOptions ||
			!strings.HasPrefix(c.Request.URL.Path, "/api/") ||
			c.Request.URL.Path == "/api/license/config" ||
			c.Request.URL.Path == "/api/license/validate" ||
			c.Request.URL.Path == "/api/user/logout" {
			c.Next()
			return
		}
		if token, err := c.Cookie(licenseCookie); err == nil && token != "" {
			if value, ok := licenseSessions.Load(token); ok {
				sess := value.(*desktopLicenseSession)
				now := time.Now()
				sess.mu.Lock()
				expired := !now.Before(sess.ExpiresAt)
				needsRecheck := !expired && now.After(sess.NextCheckAt)
				sessKey := sess.Key
				sessStudent := sess.StudentID
				lastVerified := sess.LastVerifiedAt
				sess.mu.Unlock()

				if expired {
					licenseSessions.Delete(token)
					ClearDesktopLicenseSession(c)
					c.AbortWithStatusJSON(http.StatusForbidden, gin.H{
						"success":        false,
						"licenseRevoked": true,
						"message":        "Key bản quyền đã hết hạn. Vui lòng kích hoạt lại.",
					})
					return
				}

				if needsRecheck {
					result, _, errMsg := validateLicenseOnline(c.Request.Context(), sessKey, sessStudent)
					if errMsg == "" {
						if !result.Allowed {
							licenseSessions.Delete(token)
							ClearDesktopLicenseSession(c)
							msg := result.Message
							if msg == "" {
								msg = "Key đã bị thu hồi hoặc hết hạn. Vui lòng đăng nhập lại."
							}
							c.AbortWithStatusJSON(http.StatusForbidden, gin.H{
								"success":        false,
								"licenseRevoked": true,
								"message":        msg,
							})
							return
						}
						sess.mu.Lock()
						sess.ExpiresAt = computeSessionExpiry(result.ExpiresAt)
						sess.NextCheckAt = time.Now().Add(licenseRecheckEvery)
						sess.LastVerifiedAt = time.Now()
						sess.mu.Unlock()
					} else if time.Since(lastVerified) > licenseOfflineGrace {
						licenseSessions.Delete(token)
						ClearDesktopLicenseSession(c)
						c.AbortWithStatusJSON(http.StatusForbidden, gin.H{
							"success": false,
							"message": "Không thể xác thực key với máy chủ Cloudflare. Vui lòng kiểm tra kết nối mạng.",
						})
						return
					} else {
						sess.mu.Lock()
						sess.NextCheckAt = time.Now().Add(30 * time.Second)
						sess.mu.Unlock()
					}
				}

				c.Set(licenseSessionContextKey, sess)
				c.Next()
				return
			}
		}
		c.AbortWithStatusJSON(http.StatusForbidden, gin.H{"success": false, "message": "Vui lòng kích hoạt key"})
	}
}
