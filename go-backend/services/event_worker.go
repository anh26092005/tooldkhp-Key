// Package services - Auto Event Worker
// Worker chạy nền cho chức năng auto đăng ký sự kiện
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
	"strings"
	"sync"
	"time"
)

// AutoEventSessions lưu trữ tất cả phiên auto sự kiện (thread-safe)
var AutoEventSessions sync.Map // map[string]*models.AutoEventSession

// RunAutoEvent chạy worker sự kiện trong goroutine
func RunAutoEvent(token string, eventID, dateID, objectID interface{}, eventTitle string, retries, delayMin, delayMax int, session *models.AutoEventSession) {
	ctx, cancel := context.WithCancel(context.Background())
	session.Mu.Lock()
	session.CancelFunc = cancel
	session.Mu.Unlock()
	go runAutoEventWorker(ctx, DefaultClient, token, eventID, dateID, objectID, eventTitle, retries, delayMin, delayMax, session)
}

// ScheduleAutoEvent hẹn giờ rồi chạy event worker
func ScheduleAutoEvent(token string, eventID, dateID, objectID interface{}, eventTitle string, retries, delayMin, delayMax int, targetTimeStr string, session *models.AutoEventSession) {
	client := DefaultClient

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

	label := strings.TrimSpace(eventTitle)
	if label == "" {
		label = "Sự kiện sinh viên UTH"
	}
	session.AddLog(fmt.Sprintf("⏳ Đang đợi đến %s (Giờ chuẩn) để săn vé \"%s\"...", targetTimeStr, label), "info")

	ctx, cancel := context.WithCancel(context.Background())
	session.Mu.Lock()
	session.CancelFunc = cancel
	session.Mu.Unlock()

	go func() {
		select {
		case <-time.After(waitDuration):
			session.Mu.Lock()
			if session.Active {
				session.Status = "running"
				session.Mu.Unlock()
				runAutoEventWorker(ctx, client, token, eventID, dateID, objectID, label, retries, delayMin, delayMax, session)
			} else {
				session.Mu.Unlock()
			}
		case <-ctx.Done():
			log.Println("[AutoEvent] Timer đã bị hủy")
		}
	}()
}

func runAutoEventWorker(ctx context.Context, client *http.Client, token string, eventID, dateID, objectID interface{}, eventTitle string, retries, delayMin, delayMax int, session *models.AutoEventSession) {
	registerURL := fmt.Sprintf("%s/eventWeb/register?eventId=%v", config.PortalBaseURL, eventID)
	label := strings.TrimSpace(eventTitle)
	if label == "" {
		label = "Sự kiện sinh viên UTH"
	}

	unlimited := retries <= 0
	if unlimited {
		session.AddLog(fmt.Sprintf("🚀 Bắt đầu săn vé ngầm: \"%s\" (săn liên tục đến khi thành công)", label), "info")
	} else {
		session.AddLog(fmt.Sprintf("🚀 Bắt đầu săn vé ngầm: \"%s\" (tối đa %d lượt)", label, retries), "info")
	}

	attempt := 0
	consecutiveTransient := 0

	for (unlimited || attempt < retries) && isEventSessionActive(session) && ctx.Err() == nil {
		if unlimited {
			session.AddLog(fmt.Sprintf("🔄 [Lượt %d] Đang gửi đăng ký \"%s\"...", attempt+1, label), "info")
		} else {
			session.AddLog(fmt.Sprintf("🔄 [Lượt %d/%d] Đang gửi đăng ký \"%s\"...", attempt+1, retries, label), "info")
		}

		payloadMap := map[string]interface{}{}
		if dateID != nil && strings.TrimSpace(fmt.Sprintf("%v", dateID)) != "" {
			payloadMap["dateId"] = dateID
		}
		if objectID != nil && strings.TrimSpace(fmt.Sprintf("%v", objectID)) != "" {
			payloadMap["objectId"] = objectID
		}

		var bodyReader *bytes.Reader
		if len(payloadMap) > 0 {
			payloadBytes, _ := json.Marshal(payloadMap)
			bodyReader = bytes.NewReader(payloadBytes)
		} else {
			bodyReader = bytes.NewReader([]byte("{}"))
		}

		req, err := http.NewRequestWithContext(ctx, "POST", registerURL, bodyReader)
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			session.AddLog(fmt.Sprintf("❌ Lỗi tạo request: %s", err), "error")
			attempt++
			continue
		}
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("User-Agent", config.UserAgent)
		req.Header.Set("Accept", "application/json, text/plain, */*")
		req.Header.Set("Origin", config.PortalOrigin)
		req.Header.Set("Referer", config.PortalOrigin+"/")
		req.Header.Set("Content-Type", "application/json")

		resp, err := client.Do(req)
		if err != nil {
			if ctx.Err() != nil || !isEventSessionActive(session) {
				return
			}
			consecutiveTransient++
			backoff := min(1500+consecutiveTransient*500, 5000)
			session.AddLog(fmt.Sprintf("⚠️ Tạm nghẽn kết nối (%s) — chờ %dms rồi thử lại...", err, backoff), "warning")
			if !sleepWithContext(ctx, time.Duration(backoff)*time.Millisecond) {
				return
			}
			continue
		}

		bodyBytes, _ := io.ReadAll(resp.Body)
		resp.Body.Close()

		if resp.StatusCode == 401 {
			session.AddLog("❌ Phiên đăng nhập hết hạn. Vui lòng đăng nhập lại để tiếp tục săn vé.", "error")
			session.Mu.Lock()
			session.Active = false
			session.Status = "stopped"
			session.Mu.Unlock()
			return
		}

		if resp.StatusCode == 429 || resp.StatusCode >= 500 {
			consecutiveTransient++
			backoff := min(1500+consecutiveTransient*500, 5000)
			session.AddLog(fmt.Sprintf("⚠️ Cổng trường quá tải (HTTP %d) — chờ %dms rồi thử lại...", resp.StatusCode, backoff), "warning")
			if !sleepWithContext(ctx, time.Duration(backoff)*time.Millisecond) {
				return
			}
			continue
		}

		consecutiveTransient = 0
		var resData map[string]interface{}
		if err := json.Unmarshal(bodyBytes, &resData); err == nil {
			isSuccess := true
			if s, ok := resData["success"]; ok {
				if b, ok := s.(bool); ok {
					isSuccess = b
				}
			}
			message := getStringField(resData, "message", "Đăng ký thành công")
			lower := strings.ToLower(message)
			if strings.Contains(lower, "không thành công") || strings.Contains(lower, "thất bại") {
				isSuccess = false
			}
			alreadyReg := !isSuccess && IsAlreadyRegisteredMessage(message)

			if isSuccess || alreadyReg {
				session.AddLog(fmt.Sprintf("✅ THÀNH CÔNG \"%s\": %s", label, message), "success")
				session.Mu.Lock()
				session.Status = "success"
				session.Active = false
				session.Result = map[string]interface{}{"eventTitle": label, "message": message}
				session.Mu.Unlock()
				return
			}
			session.AddLog(fmt.Sprintf("❌ \"%s\": %s", label, message), "error")
		} else {
			session.AddLog("❌ Phản hồi không hợp lệ từ cổng trường", "error")
		}

		attempt++
		if (unlimited || attempt < retries) && isEventSessionActive(session) && ctx.Err() == nil {
			if delayMax < delayMin {
				delayMax = delayMin
			}
			delay := delayMin
			if delayMax > delayMin {
				delay += rand.Intn(delayMax - delayMin + 1)
			}
			if !sleepWithContext(ctx, time.Duration(delay)*time.Millisecond) {
				return
			}
		}
	}

	session.Mu.Lock()
	if session.Active {
		session.Status = "finished"
		session.Active = false
		session.Mu.Unlock()
		session.AddLog(fmt.Sprintf("🛑 Đã hoàn thành các lượt thử cho \"%s\"", label), "warning")
	} else {
		session.Mu.Unlock()
	}
}

func isEventSessionActive(session *models.AutoEventSession) bool {
	session.Mu.Lock()
	defer session.Mu.Unlock()
	return session.Active
}
