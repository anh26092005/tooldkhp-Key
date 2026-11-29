package services

import (
	"bytes"
	"context"
	"dkhp-backend/models"
	"encoding/json"
	"io"
	"net/http"
	"sync/atomic"
	"testing"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) {
	return f(req)
}

func jsonHTTPResponse(status int, payload map[string]interface{}) *http.Response {
	b, _ := json.Marshal(payload)
	return &http.Response{
		StatusCode: status,
		Header:     make(http.Header),
		Body:       io.NopCloser(bytes.NewReader(b)),
	}
}

func TestIsAlreadyRegisteredMessage(t *testing.T) {
	trueCases := []string{
		"Môn học đã được đăng ký",
		"Môn học này đã được đăng ký trong học kỳ",
		"Học phần đã được đăng ký",
		"Lớp học phần đã được đăng ký",
		"Sinh viên đã đăng ký học phần này",
		"Bạn đã đăng ký môn học này",
		"Student already registered for course",
	}
	for _, msg := range trueCases {
		if !IsAlreadyRegisteredMessage(msg) {
			t.Errorf("expected IsAlreadyRegisteredMessage(%q) = true, got false", msg)
		}
	}

	falseCases := []string{
		"",
		"Lớp học phần không cho phép đăng ký",
		"Không cho phép đăng ký",
		"Lớp học phần đã đầy",
		"Chưa đến thời gian đăng ký",
		"Ngoài thời gian đăng ký",
		"Trùng lịch học",
		"Trùng lịch học với lớp học phần đã đăng ký",
		"Trùng thời khóa biểu",
		"Đăng ký không thành công",
		"Chưa đăng ký học phần",
	}
	for _, msg := range falseCases {
		if IsAlreadyRegisteredMessage(msg) {
			t.Errorf("expected IsAlreadyRegisteredMessage(%q) = false, got true", msg)
		}
	}
}

func TestWorkerSpamsThroughNotAllowedUntilSuccessAndDropsSiblings(t *testing.T) {
	var calls219016 int32
	var calls219017 int32

	mockClient := &http.Client{
		Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
			id := req.URL.Query().Get("idLopHocPhan")
			switch id {
			case "219016":
				n := atomic.AddInt32(&calls219016, 1)
				if n <= 14 {
					msgs := []string{
						"Lớp học phần không cho phép đăng ký",
						"Lớp học phần đã đầy",
						"Chưa đến thời gian đăng ký",
						"Trùng lịch học",
					}
					return jsonHTTPResponse(http.StatusOK, map[string]interface{}{
						"success": false,
						"message": msgs[int(n-1)%len(msgs)],
					}), nil
				}
				return jsonHTTPResponse(http.StatusOK, map[string]interface{}{
					"success": true,
					"message": "Đăng ký học phần thành công",
				}), nil
			case "219017":
				atomic.AddInt32(&calls219017, 1)
				return jsonHTTPResponse(http.StatusOK, map[string]interface{}{
					"success": false,
					"message": "Lớp học phần không cho phép đăng ký",
				}), nil
			default:
				return jsonHTTPResponse(http.StatusBadRequest, map[string]interface{}{"success": false}), nil
			}
		}),
	}

	session := &models.AutoRegisterSession{
		SessionID: "test-unlimited",
		Token:     "tok",
		Active:    true,
		Status:    "running",
		Type:      "main",
		Loop:      0, // 0 = unlimited until registered
		Delay:     1,
		DelayMax:  2,
		ClassIDs:  []string{"219016", "219017"},
		CourseGroups: []models.CourseGroup{
			{
				MaHocPhan:  "010112",
				TenHocPhan: "Lập trình mạng",
				ClassIDs:   []interface{}{"219016", "219017"},
			},
		},
		PendingClassIDs:    []string{"219016", "219017"},
		SuccessfulClassIDs: []string{},
	}

	runAutoRegistrationWorker(context.Background(), mockClient, session)

	if got := atomic.LoadInt32(&calls219016); got != 15 {
		t.Fatalf("expected 15 attempts on 219016, got %d", got)
	}
	if got := atomic.LoadInt32(&calls219017); got != 14 {
		t.Fatalf("expected backup 219017 to stop at 14 attempts after 219016 succeeded on turn 15, got %d", got)
	}
	if len(session.PendingClassIDs) != 0 {
		t.Fatalf("expected PendingClassIDs empty, got %v", session.PendingClassIDs)
	}
	if session.Status != "finished" {
		t.Fatalf("expected session.Status = finished, got %s", session.Status)
	}
}

func TestWorkerCompletesWhenPortalReportsAlreadyRegistered(t *testing.T) {
	var calls int32
	mockClient := &http.Client{
		Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
			n := atomic.AddInt32(&calls, 1)
			if n < 4 {
				return jsonHTTPResponse(http.StatusOK, map[string]interface{}{
					"success": false,
					"message": "Lớp học phần không cho phép đăng ký",
				}), nil
			}
			return jsonHTTPResponse(http.StatusOK, map[string]interface{}{
				"success": false,
				"message": "Môn học đã được đăng ký",
			}), nil
		}),
	}

	session := &models.AutoRegisterSession{
		SessionID:          "test-already-reg",
		Token:              "tok",
		Active:             true,
		Status:             "running",
		Type:               "main",
		Loop:               0,
		Delay:              1,
		DelayMax:           1,
		ClassIDs:           []string{"219016"},
		PendingClassIDs:    []string{"219016"},
		SuccessfulClassIDs: []string{},
	}

	runAutoRegistrationWorker(context.Background(), mockClient, session)

	if got := atomic.LoadInt32(&calls); got != 4 {
		t.Fatalf("expected 4 attempts before already-registered completion, got %d", got)
	}
	if len(session.PendingClassIDs) != 0 {
		t.Fatalf("expected PendingClassIDs empty, got %v", session.PendingClassIDs)
	}
	if len(session.SuccessfulClassIDs) != 1 || session.SuccessfulClassIDs[0] != "219016" {
		t.Fatalf("expected 219016 in SuccessfulClassIDs, got %v", session.SuccessfulClassIDs)
	}
}
