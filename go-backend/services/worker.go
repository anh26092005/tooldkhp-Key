// Package services - Auto DKHP Worker Engine
// Engine xử lý đăng ký học phần tự động chạy nền bằng Goroutines
package services

import (
	"bytes"
	"context"
	"dkhp-backend/config"
	"dkhp-backend/models"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"math/rand"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"
)

// AutoRegisterSessions lưu trữ tất cả phiên đăng ký tự động (thread-safe)
var AutoRegisterSessions sync.Map // map[string]*models.AutoRegisterSession

var (
	reCourseAlreadyRegistered = regexp.MustCompile(`(?:môn học|môn|học phần|lớp học phần|lớp)\s+(?:này\s+|đó\s+)?đã\s+(?:được\s+)?đăng ký`)
	reStudentAlreadyReg       = regexp.MustCompile(`(?:sinh viên|bạn)\s+đã\s+đăng ký`)
	rePrefixAlreadyReg        = regexp.MustCompile(`^đã\s+(?:được\s+)?đăng ký\s+(?:môn|học phần|lớp|trước đó)`)
	reMultiSpaces             = regexp.MustCompile(`\s+`)
)

// IsAlreadyRegisteredMessage kiểm tra chính xác thông báo từ Portal xác nhận môn/lớp ĐÃ ĐƯỢC ĐĂNG KÝ.
// Tuyệt đối trả false với các lỗi tạm thời / nghiệp vụ như:
// "Lớp học phần không cho phép đăng ký", "Lớp học phần đã đầy", "Chưa đến thời gian đăng ký", "Trùng lịch học"...
func IsAlreadyRegisteredMessage(message string) bool {
	norm := strings.ToLower(strings.TrimSpace(message))
	if norm == "" {
		return false
	}
	norm = reMultiSpaces.ReplaceAllString(norm, " ")

	disallowedSubstrings := []string{
		"không cho phép",
		"chưa cho phép",
		"không được phép",
		"chưa mở",
		"đã khóa",
		"đã đầy",
		"hết chỗ",
		"quá sĩ số",
		"đủ sĩ số",
		"chưa đến thời gian",
		"ngoài thời gian",
		"hết thời gian",
		"chưa tới giờ",
		"trùng lịch",
		"trùng thời khóa biểu",
		"trùng tiết",
		"xung đột",
		"không thành công",
		"không thể đăng ký",
		"chưa đăng ký",
		"hủy đăng ký",
	}
	for _, sub := range disallowedSubstrings {
		if strings.Contains(norm, sub) {
			return false
		}
	}

	if strings.Contains(norm, "already registered") || strings.Contains(norm, "already enrolled") {
		return true
	}

	return reCourseAlreadyRegistered.MatchString(norm) ||
		reStudentAlreadyReg.MatchString(norm) ||
		rePrefixAlreadyReg.MatchString(norm)
}

func sleepWithContext(ctx context.Context, d time.Duration) bool {
	if d <= 0 {
		return ctx.Err() == nil
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-timer.C:
		return true
	case <-ctx.Done():
		return false
	}
}

func isRegisterSessionActive(session *models.AutoRegisterSession) bool {
	session.Mu.Lock()
	defer session.Mu.Unlock()
	return session.Active
}

// StartAutoRegistration khởi tạo và chạy worker đăng ký tự động
func StartAutoRegistration(session *models.AutoRegisterSession) {
	client := DefaultClient
	if session.ProxyURL != "" {
		proxyClient, err := NewHTTPClientWithProxy(session.ProxyURL)
		if err != nil {
			session.AddLog(fmt.Sprintf("❌ Lỗi cấu hình Proxy '%s': %s. Dùng kết nối trực tiếp.", session.ProxyURL, err), "error")
		} else {
			client = proxyClient
			session.AddLog(fmt.Sprintf("🔒 Sử dụng Proxy: %s", session.ProxyURL), "info")
		}
	}

	session.Mu.Lock()
	if session.Status == "waiting" {
		session.Mu.Unlock()
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	session.CancelFunc = cancel
	session.Mu.Unlock()

	go runAutoRegistrationWorker(ctx, client, session)
}

// ScheduleAutoRegistration hẹn giờ rồi chạy worker
func ScheduleAutoRegistration(session *models.AutoRegisterSession, targetTimeStr string) {
	client := DefaultClient
	if session.ProxyURL != "" {
		proxyClient, err := NewHTTPClientWithProxy(session.ProxyURL)
		if err != nil {
			session.AddLog(fmt.Sprintf("❌ Lỗi cấu hình Proxy: %s. Dùng kết nối trực tiếp.", err), "error")
		} else {
			client = proxyClient
			session.AddLog(fmt.Sprintf("🔒 Sử dụng Proxy: %s", session.ProxyURL), "info")
		}
	}

	offset := SyncTimeOffset(client)
	session.AddLog(fmt.Sprintf("⏳ Máy bạn lệch %ds so với giờ chuẩn. Hệ thống đã tự động bù giờ!", int(offset.Seconds())), "warning")

	waitDuration, err := CalculateWaitDuration(targetTimeStr, offset)
	if err != nil {
		session.AddLog(fmt.Sprintf("❌ Lỗi parse thời gian hẹn: %s", err), "error")
		session.Mu.Lock()
		session.Status = "finished"
		session.Active = false
		session.Mu.Unlock()
		return
	}

	session.AddLog(fmt.Sprintf("⏳ Đang đợi đến %s (Giờ chuẩn) để bắt đầu ĐKHP... (còn ~%.1f giây)", targetTimeStr, waitDuration.Seconds()), "info")

	ctx, cancel := context.WithCancel(context.Background())
	session.Mu.Lock()
	session.CancelFunc = cancel
	session.Mu.Unlock()

	go func() {
		if !sleepWithContext(ctx, waitDuration) {
			log.Printf("[AutoDKHP][%s] Timer đã bị hủy", session.SessionID)
			return
		}
		session.Mu.Lock()
		if session.Active {
			session.Status = "running"
			session.Mu.Unlock()
			runAutoRegistrationWorker(ctx, client, session)
		} else {
			session.Mu.Unlock()
		}
	}()
}

// runAutoRegistrationWorker là vòng lặp chính của engine đăng ký.
// Chỉ dừng một lớp/môn khi:
// 1. Đăng ký thành công (success == true)
// 2. Portal xác nhận môn/lớp đã được đăng ký (IsAlreadyRegisteredMessage == true)
// 3. Người dùng bấm Dừng / lỗi tài khoản-mật khẩu không thể đăng nhập lại.
func runAutoRegistrationWorker(ctx context.Context, client *http.Client, session *models.AutoRegisterSession) {
	session.Mu.Lock()
	currentToken := session.Token
	regType := session.Type
	maxLoop := session.Loop
	delay := session.Delay
	delayMax := session.DelayMax
	initialList := append([]string(nil), session.PendingClassIDs...)
	session.Mu.Unlock()

	if delay <= 0 {
		delay = 360
	}
	if delayMax < delay {
		delayMax = delay
	}

	registerBaseURL := config.PortalBaseURL + "/dkhp/dangKyLopHocPhan"
	if regType == "extra" {
		registerBaseURL = config.PortalBaseURL + "/dkhpdk/dangKyLopHocPhan"
	}

	unlimited := maxLoop <= 0
	if unlimited {
		session.AddLog(
			fmt.Sprintf("🚀 Bắt đầu tiến trình ĐKHP ngầm: %d lớp (%s) - Spam liên tục đến khi đăng ký xong",
				len(initialList),
				strings.Join(initialList, ", ")),
			"info",
		)
	} else {
		session.AddLog(
			fmt.Sprintf("🚀 Bắt đầu tiến trình ĐKHP ngầm: %d lớp (%s) - Tối đa %d lượt",
				len(initialList),
				strings.Join(initialList, ", "),
				maxLoop),
			"info",
		)
	}
	session.AddLog("🛡️ Tự phục hồi: Đã bật Auto Re-login khi đứt phiên & không dừng sớm trước lỗi cổng trường.", "info")

	currentIteration := 0
	consecutiveServerErr := 0

	for (unlimited || currentIteration < maxLoop) && isRegisterSessionActive(session) && ctx.Err() == nil {
		session.Mu.Lock()
		pendingCount := len(session.PendingClassIDs)
		if pendingCount == 0 {
			session.Mu.Unlock()
			break
		}
		currentBatch := make([]string, pendingCount)
		copy(currentBatch, session.PendingClassIDs)
		session.Mu.Unlock()

		if unlimited {
			session.AddLog(
				fmt.Sprintf("===== Lượt thử %d (Còn %d lớp cần ĐK) =====", currentIteration+1, pendingCount),
				"info",
			)
		} else {
			session.AddLog(
				fmt.Sprintf("===== Lượt thử %d/%d (Còn %d lớp cần ĐK) =====", currentIteration+1, maxLoop, pendingCount),
				"info",
			)
		}

		iterationRetryNeeded := false

		for _, classID := range currentBatch {
			if !isRegisterSessionActive(session) || ctx.Err() != nil {
				session.Mu.Lock()
				session.Status = "stopped"
				session.Mu.Unlock()
				return
			}

			// Kiểm tra xem classID còn trong pending không (có thể đã bị loại cùng nhóm môn)
			session.Mu.Lock()
			stillPending := contains(session.PendingClassIDs, classID)
			session.Mu.Unlock()
			if !stillPending {
				continue
			}

			session.AddLog(fmt.Sprintf("🔄 Thử đăng ký lớp: %s", classID), "info")

			registerURL := fmt.Sprintf("%s?idLopHocPhan=%s", registerBaseURL, classID)
			req, err := http.NewRequestWithContext(ctx, "POST", registerURL, bytes.NewReader([]byte("{}")))
			if err != nil {
				if ctx.Err() != nil {
					return
				}
				session.AddLog(fmt.Sprintf("❌ Lỗi tạo request: %s (Lớp: %s)", err, classID), "error")
				continue
			}
			req.Header.Set("Authorization", "Bearer "+currentToken)
			req.Header.Set("User-Agent", config.UserAgent)
			req.Header.Set("Accept", "application/json, text/plain, */*")
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Origin", config.PortalOrigin)
			req.Header.Set("Referer", config.PortalOrigin+"/")

			resp, err := client.Do(req)
			if err != nil {
				if ctx.Err() != nil || !isRegisterSessionActive(session) {
					session.Mu.Lock()
					session.Status = "stopped"
					session.Mu.Unlock()
					return
				}
				consecutiveServerErr++
				waitMs := min(1500+consecutiveServerErr*500, 5000)
				session.AddLog(fmt.Sprintf("⚠️ Mạng/Cổng trường nghẽn (%s). Giữ nguyên lượt thử, chờ %dms rồi thử lại...", err.Error(), waitMs), "warning")
				if !sleepWithContext(ctx, time.Duration(waitMs)*time.Millisecond) {
					return
				}
				iterationRetryNeeded = true
				break
			}

			bodyBytes, _ := io.ReadAll(resp.Body)
			resp.Body.Close()

			statusCode := resp.StatusCode

			if statusCode == 401 {
				session.AddLog("⚠️ Token hết hạn hoặc bị ngắt! Đang thử đăng nhập lại...", "warning")
				newToken := tryServerRelogin(ctx, client, session)
				if newToken != "" {
					currentToken = newToken
					iterationRetryNeeded = true
					break
				}
				session.AddLog("❌ Không thể đăng nhập lại (sai tài khoản/mật khẩu hoặc thiếu thông tin). Dừng tiến trình.", "error")
				session.Mu.Lock()
				session.Active = false
				session.Status = "stopped"
				session.Mu.Unlock()
				return
			}

			if statusCode == 429 || statusCode >= 500 {
				consecutiveServerErr++
				waitMs := min(1500+consecutiveServerErr*500, 5000)
				errMsg := truncate(string(bodyBytes), 100)
				session.AddLog(fmt.Sprintf("⚠️ Cổng trường quá tải/giới hạn tốc độ (HTTP %d: %s). Giữ nguyên lượt thử, chờ %dms rồi thử lại...", statusCode, errMsg, waitMs), "warning")
				if !sleepWithContext(ctx, time.Duration(waitMs)*time.Millisecond) {
					return
				}
				iterationRetryNeeded = true
				break
			}

			var resData map[string]interface{}
			if err := json.Unmarshal(bodyBytes, &resData); err != nil {
				consecutiveServerErr++
				waitMs := min(1000+consecutiveServerErr*400, 4000)
				session.AddLog(fmt.Sprintf("⚠️ Phản hồi chưa hợp lệ từ cổng trường (Lớp: %s). Chờ %dms rồi tiếp tục spam...", classID, waitMs), "warning")
				if !sleepWithContext(ctx, time.Duration(waitMs)*time.Millisecond) {
					return
				}
				iterationRetryNeeded = true
				break
			}

			consecutiveServerErr = 0
			isSuccess := checkRegistrationSuccess(resData)
			message := getStringField(resData, "message", "")
			alreadyRegistered := !isSuccess && IsAlreadyRegisteredMessage(message)

			if message == "" {
				if isSuccess {
					message = "Đăng ký thành công"
				} else {
					message = "Chưa đăng ký được"
				}
			}

			if isSuccess || alreadyRegistered {
				if isSuccess {
					session.AddLog(fmt.Sprintf("✅ THÀNH CÔNG: %s (Lớp: %s)", message, classID), "success")
				} else {
					session.AddLog(fmt.Sprintf("✅ ĐÃ ĐĂNG KÝ: %s (Lớp: %s)", message, classID), "success")
				}

				session.Mu.Lock()
				if !contains(session.SuccessfulClassIDs, classID) {
					session.SuccessfulClassIDs = append(session.SuccessfulClassIDs, classID)
				}
				removedSiblings := removeSiblingClasses(session, classID)
				if removedSiblings == "" {
					session.PendingClassIDs = removeFromSlice(session.PendingClassIDs, classID)
				}
				remaining := len(session.PendingClassIDs)
				doneAll := remaining == 0
				if doneAll {
					session.Status = "finished"
					session.Active = false
					session.Result = map[string]interface{}{
						"message":            "Đã đăng ký hoàn tất tất cả các lớp",
						"successfulClassIds": session.SuccessfulClassIDs,
					}
				}
				session.Mu.Unlock()

				if removedSiblings != "" {
					session.AddLog(removedSiblings, "success")
				} else {
					session.AddLog(fmt.Sprintf("🗑️ Đã hoàn tất lớp %s. Còn lại: %d lớp", classID, remaining), "info")
				}

				if doneAll {
					session.AddLog("🎉 ĐÃ ĐĂNG KÝ HOÀN TẤT TẤT CẢ CÁC LỚP!", "success")
					return
				}
			} else {
				// Tuyệt đối không dừng sớm với các lỗi "Lớp học phần không cho phép đăng ký", "Lớp đã đầy", "Chưa đến thời gian", "Trùng lịch"...
				session.AddLog(fmt.Sprintf("❌ Chưa được: %s (Lớp: %s)", message, classID), "error")
			}
		}

		if iterationRetryNeeded {
			continue
		}

		currentIteration++

		session.Mu.Lock()
		shouldContinue := (unlimited || currentIteration < maxLoop) && session.Active && len(session.PendingClassIDs) > 0
		session.Mu.Unlock()

		if shouldContinue && ctx.Err() == nil {
			randomDelay := delay
			if delayMax > delay {
				randomDelay += rand.Intn(delayMax - delay + 1)
			}
			session.AddLog(fmt.Sprintf("⏳ Chờ %dms trước lượt tiếp theo...", randomDelay), "warning")
			if !sleepWithContext(ctx, time.Duration(randomDelay)*time.Millisecond) {
				session.Mu.Lock()
				session.Status = "stopped"
				session.Mu.Unlock()
				return
			}
		}
	}

	session.Mu.Lock()
	if !session.Active && session.Status == "stopped" {
		session.Mu.Unlock()
		return
	}
	session.Status = "finished"
	session.Active = false
	pendingLeft := len(session.PendingClassIDs)
	pendingStr := strings.Join(session.PendingClassIDs, ", ")
	session.Mu.Unlock()

	if pendingLeft == 0 {
		session.AddLog("🎉 ĐÃ ĐĂNG KÝ HOÀN TẤT TẤT CẢ CÁC LỚP!", "success")
	} else {
		session.AddLog(
			fmt.Sprintf("🛑 Đã hoàn thành %d lượt thử. Chưa đăng ký được %d lớp: %s", maxLoop, pendingLeft, pendingStr),
			"warning",
		)
	}
}

// tryServerRelogin đăng nhập lại bằng credentials lưu sẵn
func tryServerRelogin(ctx context.Context, client *http.Client, session *models.AutoRegisterSession) string {
	session.Mu.Lock()
	creds := session.Credentials
	session.Mu.Unlock()

	if creds == nil || creds.Username == "" || creds.Password == "" {
		return ""
	}

	session.AddLog("🔄 [AutoReLogin] Phiên làm việc hết hạn! Máy chủ đang tự động đăng nhập lại cổng trường...", "warning")

	loginBody, _ := json.Marshal(map[string]string{
		"username": creds.Username,
		"password": creds.Password,
	})

	req, err := http.NewRequestWithContext(ctx, "POST", config.PortalBaseURL+"/user/login", bytes.NewReader(loginBody))
	if err != nil {
		return ""
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", config.UserAgent)
	req.Header.Set("Origin", config.PortalOrigin)
	req.Header.Set("Referer", config.PortalOrigin+"/")

	resp, err := client.Do(req)
	if err != nil {
		session.AddLog(fmt.Sprintf("❌ [AutoReLogin] Đăng nhập lại thất bại: %s", err), "error")
		return ""
	}
	defer resp.Body.Close()

	bodyBytes, _ := io.ReadAll(resp.Body)
	var result map[string]interface{}
	if err := json.Unmarshal(bodyBytes, &result); err != nil {
		return ""
	}

	if success, ok := result["success"].(bool); ok && success {
		if token, ok := result["token"].(string); ok && token != "" {
			session.Mu.Lock()
			session.Token = token
			session.Mu.Unlock()
			session.AddLog("✅ [AutoReLogin] Đã tự động cấp lại token mới trên máy chủ!", "success")
			return token
		}
	}

	session.AddLog("❌ [AutoReLogin] Tài khoản hoặc mật khẩu không hợp lệ.", "error")
	return ""
}

// checkRegistrationSuccess kiểm tra response đăng ký có thành công thật sự không (success === true)
func checkRegistrationSuccess(resData map[string]interface{}) bool {
	if success, ok := resData["success"]; ok {
		if b, ok := success.(bool); ok {
			return b
		}
	}

	if isErr, ok := resData["isError"]; ok {
		if b, ok := isErr.(bool); ok && b {
			return false
		}
	}

	if msg, ok := resData["message"].(string); ok {
		lower := strings.ToLower(msg)
		if strings.Contains(lower, "thất bại") ||
			strings.Contains(lower, "không thành công") ||
			strings.Contains(lower, "không cho phép") ||
			strings.Contains(lower, "đã đầy") ||
			strings.Contains(lower, "trùng lịch") ||
			strings.Contains(lower, "chưa đến thời gian") ||
			strings.Contains(lower, "lỗi") {
			return false
		}
	}

	return false
}

// removeSiblingClasses loại bỏ cả lớp vừa xong và các lớp dự phòng cùng nhóm môn khỏi hàng đợi.
// Gọi bên trong session.Mu.Lock().
func removeSiblingClasses(session *models.AutoRegisterSession, classID string) string {
	for _, group := range session.CourseGroups {
		groupIDs := toStringSlice(group.ClassIDs)
		if !contains(groupIDs, classID) {
			continue
		}

		session.PendingClassIDs = removeMultipleFromSlice(session.PendingClassIDs, groupIDs)

		if len(groupIDs) <= 1 {
			return ""
		}

		otherSiblings := []string{}
		for _, gid := range groupIDs {
			if gid != classID {
				otherSiblings = append(otherSiblings, gid)
			}
		}

		courseName := group.TenHocPhan
		if courseName == "" {
			courseName = group.MaHocPhan
		}
		return fmt.Sprintf("🎉 Môn [%s] đã hoàn tất ở lớp %s! Tự động loại bỏ %d lớp dự phòng còn lại (%s) khỏi hàng đợi.",
			courseName, classID, len(otherSiblings), strings.Join(otherSiblings, ", "))
	}
	return ""
}

// ========== Utility functions ==========

func toStringSlice(arr []interface{}) []string {
	result := make([]string, len(arr))
	for i, v := range arr {
		result[i] = fmt.Sprintf("%v", v)
	}
	return result
}

func contains(slice []string, item string) bool {
	for _, s := range slice {
		if s == item {
			return true
		}
	}
	return false
}

func removeFromSlice(slice []string, item string) []string {
	result := make([]string, 0, len(slice))
	for _, s := range slice {
		if s != item {
			result = append(result, s)
		}
	}
	return result
}

func removeMultipleFromSlice(slice []string, items []string) []string {
	itemSet := make(map[string]bool)
	for _, item := range items {
		itemSet[item] = true
	}
	result := make([]string, 0, len(slice))
	for _, s := range slice {
		if !itemSet[s] {
			result = append(result, s)
		}
	}
	return result
}

func getStringField(m map[string]interface{}, key, defaultVal string) string {
	if v, ok := m[key]; ok {
		if s, ok := v.(string); ok {
			return s
		}
	}
	return defaultVal
}

func truncate(s string, maxLen int) string {
	if len(s) <= maxLen {
		return s
	}
	return s[:maxLen] + "..."
}
