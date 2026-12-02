// Package config chứa các hằng số cấu hình cho ứng dụng ĐKHP
package config

import "time"

// LicenseServerURL is set at build time for the licensed desktop executable.
var LicenseServerURL string

const (
	// PortalBaseURL là URL gốc của API Portal trường UT
	PortalBaseURL = "https://portal.ut.edu.vn/api/v1"

	// PortalOrigin dùng cho header Origin khi proxy request
	PortalOrigin = "https://portal.ut.edu.vn"

	// RequestTimeout là thời gian tối đa cho mỗi HTTP request proxy
	RequestTimeout = 15 * time.Second

	// DefaultPort là port mặc định khi không có biến môi trường PORT
	DefaultPort = 3000

	// MultiPortCount là số lượng port mở mặc định (1 cổng: 3000)
	MultiPortCount = 1

	// AdminPassword là mật khẩu quản trị mặc định
	AdminPassword = "Concat123@"

	// UserAgent giả lập trình duyệt Chrome cho các request proxy
	UserAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
)
