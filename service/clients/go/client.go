package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const (
	DefaultOrigin    = "http://127.0.0.1:8080"
	MaxInputBytes    = 16 * 1024 * 1024
	MaxResponseBytes = 32 * 1024 * 1024
	DefaultTimeout   = 30 * time.Second
)

var (
	formatRe    = regexp.MustCompile(`^[A-Za-z0-9]{1,16}$`)
	base64Re    = regexp.MustCompile(`^[A-Za-z0-9+/]+={0,2}$`)
	remoteURIRe = regexp.MustCompile(`(?i)^\s*(?:[a-z][a-z0-9+.-]*://|(?:data|blob|file):)`)
)

type OutputItem struct {
	RequestedWidth *int     `json:"requestedWidth,omitempty"`
	DataBase64     string   `json:"dataBase64"`
	Width          int      `json:"width"`
	Height         int      `json:"height"`
	Format         string   `json:"format"`
	ActualSSIM     *float64 `json:"actualSsim,omitempty"`
	TargetSSIM     *float64 `json:"targetSsim,omitempty"`
	ThresholdMet   *bool    `json:"thresholdMet,omitempty"`
	SizeTargetMet  *bool    `json:"sizeTargetMet,omitempty"`
	SSIM           *float64 `json:"ssim,omitempty"`
	Data           []byte   `json:"-"`
}

type variantsResponse struct {
	Variants []OutputItem `json:"variants"`
}

type apiError struct {
	Error struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	} `json:"error"`
}

func ParseLocalOrigin(origin string) (string, error) {
	if origin == "" {
		origin = DefaultOrigin
	}
	if strings.ContainsAny(origin, " \t\r\n\x00@?") || strings.Contains(origin, "#") {
		return "", errors.New("invalid origin URL")
	}
	u, err := url.Parse(origin)
	if err != nil {
		return "", err
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return "", fmt.Errorf("unsupported scheme: %s", u.Scheme)
	}
	if u.User != nil {
		return "", errors.New("origin must not contain credentials")
	}
	if u.ForceQuery || u.RawQuery != "" || u.Fragment != "" || (u.Path != "" && u.Path != "/") {
		return "", errors.New("origin must not contain path, query, or fragment")
	}
	host := strings.ToLower(u.Hostname())
	if host != "127.0.0.1" && host != "localhost" && host != "::1" {
		return "", fmt.Errorf("non-loopback origin rejected: %s", host)
	}
	hostOut := host
	if host == "::1" {
		hostOut = "[::1]"
	}
	portOut := ""
	if p := u.Port(); p != "" {
		n, err := strconv.Atoi(p)
		if err != nil || n < 1 || n > 65535 {
			return "", fmt.Errorf("invalid port: %s", p)
		}
		portOut = ":" + p
	}
	return fmt.Sprintf("%s://%s%s", u.Scheme, hostOut, portOut), nil
}

func getBearerToken() (string, error) {
	token := os.Getenv("BEARER_TOKEN")
	if token == "" {
		return "", nil
	}
	if strings.ContainsAny(token, " \t\r\n") {
		return "", errors.New("BEARER_TOKEN must not contain whitespace")
	}
	return token, nil
}

func normalizeFormat(fmtStr string) string {
	low := strings.ToLower(strings.TrimSpace(fmtStr))
	if low == "jpg" {
		return "jpeg"
	}
	return low
}

func isValidSSIM(v float64) bool {
	return !math.IsNaN(v) && !math.IsInf(v, 0) && v >= 0 && v <= 1
}

func extractMinSsim(options map[string]any) *float64 {
	if options == nil {
		return nil
	}
	switch v := options["minSsim"].(type) {
	case float64:
		return &v
	case int:
		f := float64(v)
		return &f
	default:
		return nil
	}
}

func validateItem(item *OutputItem, options map[string]any) error {
	if item.DataBase64 == "" || len(item.DataBase64) > MaxResponseBytes || len(item.DataBase64)%4 != 0 || !base64Re.MatchString(item.DataBase64) {
		return errors.New("missing or invalid dataBase64")
	}
	data, err := base64.StdEncoding.Strict().DecodeString(item.DataBase64)
	if err != nil || len(data) == 0 || len(data) > MaxResponseBytes {
		return errors.New("invalid dataBase64 encoding or size")
	}
	item.Data = data
	if item.Width <= 0 || item.Height <= 0 || !formatRe.MatchString(item.Format) {
		return errors.New("invalid dimensions or format in response")
	}
	if item.RequestedWidth != nil && *item.RequestedWidth <= 0 {
		return errors.New("invalid requestedWidth in response")
	}
	if options != nil {
		if opted, ok := options["format"].(string); ok {
			opted = strings.TrimSpace(opted)
			if opted != "" && !strings.EqualFold(opted, "auto") && normalizeFormat(item.Format) != normalizeFormat(opted) {
				return fmt.Errorf("response format %s does not match requested format %s", item.Format, opted)
			}
		}
	}
	if item.ActualSSIM == nil && item.SSIM != nil {
		item.ActualSSIM = item.SSIM
	}
	if item.ActualSSIM == nil || !isValidSSIM(*item.ActualSSIM) {
		return errors.New("invalid actualSsim metadata in response")
	}
	if item.TargetSSIM != nil && !isValidSSIM(*item.TargetSSIM) {
		return errors.New("invalid targetSsim metadata in response")
	}
	if strict, _ := options["strict"].(bool); strict {
		if item.ThresholdMet != nil && !*item.ThresholdMet {
			return fmt.Errorf("strict SSIM target missed (actualSsim=%v)", *item.ActualSSIM)
		}
		if item.SizeTargetMet != nil && !*item.SizeTargetMet {
			return errors.New("strict size target missed")
		}
		if minSsim := extractMinSsim(options); minSsim != nil && *item.ActualSSIM < *minSsim {
			return fmt.Errorf("strict actualSsim %v below requested minSsim %v", *item.ActualSSIM, *minSsim)
		}
		if item.TargetSSIM != nil && *item.ActualSSIM < *item.TargetSSIM {
			return fmt.Errorf("strict actualSsim %v below targetSsim %v", *item.ActualSSIM, *item.TargetSSIM)
		}
	}
	return nil
}

func postJSON(origin, route string, payload any, timeout time.Duration) ([]byte, error) {
	if timeout <= 0 {
		return nil, errors.New("timeout must be > 0")
	}
	base, err := ParseLocalOrigin(origin)
	if err != nil {
		return nil, err
	}
	token, err := getBearerToken()
	if err != nil {
		return nil, err
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, base+route, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	var transport *http.Transport
	if dt, ok := http.DefaultTransport.(*http.Transport); ok {
		transport = dt.Clone()
		transport.Proxy = nil
	} else {
		transport = &http.Transport{Proxy: nil}
	}
	client := &http.Client{
		Timeout:   timeout,
		Transport: transport,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			return errors.New("redirects are disabled")
		},
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.ContentLength > MaxResponseBytes {
		return nil, fmt.Errorf("response exceeds MaxResponseBytes (%d)", MaxResponseBytes)
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, MaxResponseBytes+1))
	if err != nil {
		return nil, err
	}
	if len(raw) > MaxResponseBytes {
		return nil, fmt.Errorf("response exceeds MaxResponseBytes (%d)", MaxResponseBytes)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		var ae apiError
		if json.Unmarshal(raw, &ae) == nil && ae.Error.Message != "" {
			if ae.Error.Code != "" {
				return nil, fmt.Errorf("%s: %s", ae.Error.Code, ae.Error.Message)
			}
			return nil, errors.New(ae.Error.Message)
		}
		return nil, fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	return raw, nil
}

func ReadLocalImageBytes(path string) ([]byte, error) {
	if path == "" || strings.ContainsRune(path, '\x00') || remoteURIRe.MatchString(path) {
		return nil, errors.New("only local file paths are allowed")
	}
	// Precheck before open avoids blocking on existing FIFOs, and openRegularCandidate
	// uses O_NONBLOCK on Unix (with os.Open fallback on !unix) before f.Stat/SameFile checks.
	preInfo, err := os.Stat(path)
	if err != nil {
		return nil, err
	}
	if !preInfo.Mode().IsRegular() {
		return nil, errors.New("input path is not a regular file")
	}
	if preInfo.Size() <= 0 || preInfo.Size() > MaxInputBytes {
		return nil, fmt.Errorf("input size %d out of bounds (1..%d)", preInfo.Size(), MaxInputBytes)
	}
	f, err := openRegularCandidate(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, errors.New("input path is not a regular file")
	}
	if !os.SameFile(preInfo, info) {
		return nil, errors.New("input path changed during open")
	}
	if info.Size() <= 0 || info.Size() > MaxInputBytes {
		return nil, fmt.Errorf("input size %d out of bounds (1..%d)", info.Size(), MaxInputBytes)
	}
	data, err := io.ReadAll(io.LimitReader(f, MaxInputBytes+1))
	if err != nil {
		return nil, err
	}
	if len(data) == 0 || len(data) > MaxInputBytes {
		return nil, fmt.Errorf("input size %d out of bounds (1..%d)", len(data), MaxInputBytes)
	}
	return data, nil
}

func wireOptions(options map[string]any) map[string]any {
	wire := make(map[string]any, len(options))
	for k, v := range options {
		if k == "strict" {
			continue
		}
		wire[k] = v
	}
	return wire
}

func Optimize(input []byte, options map[string]any, origin string, timeout time.Duration) (*OutputItem, error) {
	if len(input) == 0 || len(input) > MaxInputBytes {
		return nil, fmt.Errorf("input size %d out of bounds", len(input))
	}
	opts := options
	if opts == nil {
		opts = map[string]any{}
	}
	raw, err := postJSON(origin, "/v1/optimize", map[string]any{
		"imageBase64": base64.StdEncoding.EncodeToString(input),
		"options":     wireOptions(opts),
	}, timeout)
	if err != nil {
		return nil, err
	}
	var item OutputItem
	if err := json.Unmarshal(raw, &item); err != nil {
		return nil, err
	}
	if err := validateItem(&item, opts); err != nil {
		return nil, err
	}
	return &item, nil
}

func Variants(input []byte, widths []int, options map[string]any, origin string, timeout time.Duration) ([]OutputItem, error) {
	if len(input) == 0 || len(input) > MaxInputBytes {
		return nil, fmt.Errorf("input size %d out of bounds", len(input))
	}
	if len(widths) == 0 {
		return nil, errors.New("widths must be non-empty")
	}
	for _, w := range widths {
		if w <= 0 {
			return nil, errors.New("widths must contain positive integers")
		}
	}
	opts := options
	if opts == nil {
		opts = map[string]any{}
	}
	raw, err := postJSON(origin, "/v1/variants", map[string]any{
		"imageBase64": base64.StdEncoding.EncodeToString(input),
		"widths":      widths,
		"options":     wireOptions(opts),
	}, timeout)
	if err != nil {
		return nil, err
	}
	var vr variantsResponse
	if err := json.Unmarshal(raw, &vr); err != nil {
		return nil, err
	}
	if vr.Variants == nil {
		return nil, errors.New("missing variants array in response")
	}
	for i := range vr.Variants {
		if err := validateItem(&vr.Variants[i], opts); err != nil {
			return nil, err
		}
	}
	return vr.Variants, nil
}

func writeExclusive(path string, data []byte) error {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0644)
	if err != nil {
		return err
	}
	_, werr := f.Write(data)
	cerr := f.Close()
	if werr != nil {
		return werr
	}
	return cerr
}

func main() {
	args := os.Args[1:]
	origin := os.Getenv("SERVICE_ORIGIN")
	if len(args) >= 3 && args[0] == "optimize" {
		opts := map[string]any{}
		if len(args) > 3 {
			if err := json.Unmarshal([]byte(args[3]), &opts); err != nil {
				fmt.Fprintln(os.Stderr, err)
				os.Exit(1)
			}
		}
		b, err := ReadLocalImageBytes(args[1])
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		res, err := Optimize(b, opts, origin, DefaultTimeout)
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		if err := writeExclusive(args[2], res.Data); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		_ = json.NewEncoder(os.Stdout).Encode(map[string]any{
			"width":         res.Width,
			"height":        res.Height,
			"format":        res.Format,
			"actualSsim":    res.ActualSSIM,
			"targetSsim":    res.TargetSSIM,
			"thresholdMet":  res.ThresholdMet,
			"sizeTargetMet": res.SizeTargetMet,
		})
		return
	}
	if len(args) >= 4 && args[0] == "variants" {
		var widths []int
		if err := json.Unmarshal([]byte(args[2]), &widths); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		seenWidths := make(map[int]struct{}, len(widths))
		for _, w := range widths {
			if _, dup := seenWidths[w]; dup {
				fmt.Fprintf(os.Stderr, "duplicate CLI width: %d\n", w)
				os.Exit(1)
			}
			seenWidths[w] = struct{}{}
		}
		opts := map[string]any{}
		if len(args) > 4 {
			if err := json.Unmarshal([]byte(args[4]), &opts); err != nil {
				fmt.Fprintln(os.Stderr, err)
				os.Exit(1)
			}
		}
		b, err := ReadLocalImageBytes(args[1])
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		items, err := Variants(b, widths, opts, origin, DefaultTimeout)
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		seenFiles := make(map[string]struct{}, len(items))
		outFiles := make([]string, len(items))
		for i, item := range items {
			w := item.Width
			if item.RequestedWidth != nil {
				w = *item.RequestedWidth
			}
			name := fmt.Sprintf("%d.%s", w, item.Format)
			key := strings.ToLower(name)
			if _, dup := seenFiles[key]; dup {
				fmt.Fprintf(os.Stderr, "duplicate CLI output filename: %s\n", name)
				os.Exit(1)
			}
			seenFiles[key] = struct{}{}
			outFiles[i] = filepath.Join(args[3], name)
		}
		if err := os.MkdirAll(args[3], 0755); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		for i, item := range items {
			if err := writeExclusive(outFiles[i], item.Data); err != nil {
				fmt.Fprintln(os.Stderr, err)
				os.Exit(1)
			}
		}
		return
	}
	fmt.Fprintln(os.Stderr, "Usage: client <optimize input out [optionsJson] | variants input widthsJson outDir [optionsJson]>")
	os.Exit(2)
}
