// Cuewise desktop. Only packaged web assets are served, on loopback only.
package main

import (
	"embed"
	"io"
	"io/fs"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"time"
)

//go:embed all:site
var bundle embed.FS

const addr = "127.0.0.1:38647"
const origin = "http://" + addr

func launch() {
	link := origin + "/zh-CN#studio"
	if runtime.GOOS == "darwin" {
		for _, p := range []string{"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"} {
			if exec.Command(p, "--app="+link).Start() == nil {
				return
			}
		}
		exec.Command("open", link).Start()
	} else if runtime.GOOS == "windows" {
		for _, base := range []string{"ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA"} {
			if dir := os.Getenv(base); dir != "" {
				for _, path := range []string{"Microsoft/Edge/Application/msedge.exe", "Google/Chrome/Application/chrome.exe"} {
					if exec.Command(filepath.Join(dir, path), "--app="+link).Start() == nil {
						return
					}
				}
			}
		}
		exec.Command("rundll32", "url.dll,FileProtocolHandler", link).Start()
	}
}
func main() {
	assets, _ := fs.Sub(bundle, "site")
	files := http.FileServerFS(assets)
	endpoints := map[string]string{
		"/api/translate":    "https://cuewise.dpdns.org/api/translate",
		"/desktop/ollama":   "http://127.0.0.1:11434/v1/chat/completions",
		"/desktop/lmstudio": "http://127.0.0.1:1234/v1/chat/completions",
		"/desktop/whisper":  "http://127.0.0.1:8080/inference",
	}
	client := http.Client{Timeout: 30 * time.Minute, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	var last atomic.Int64
	last.Store(time.Now().Unix())
	var active atomic.Int64
	srv := http.Server{Addr: addr, ReadHeaderTimeout: 10 * time.Second}
	srv.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != addr {
			http.Error(w, "invalid host", 403)
			return
		}
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
		path := r.URL.Path
		if remote, ok := endpoints[path]; ok {
			if r.Method != "POST" || r.Header.Get("Origin") != origin {
				http.Error(w, "invalid origin", 403)
				return
			}
			active.Add(1)
			defer active.Add(-1)
			req, err := http.NewRequestWithContext(r.Context(), "POST", remote, r.Body)
			if err != nil {
				http.Error(w, "bad request", 400)
				return
			}
			req.Header.Set("Content-Type", r.Header.Get("Content-Type"))
			req.ContentLength = r.ContentLength
			res, err := client.Do(req)
			if err != nil {
				http.Error(w, "unavailable", 503)
				return
			}
			defer res.Body.Close()
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Cache-Control", "no-store")
			w.WriteHeader(res.StatusCode)
			io.Copy(w, res.Body)
			return
		}
		if r.Method != "GET" && r.Method != "HEAD" {
			http.Error(w, "method", 405)
			return
		}
		if path == "/desktop/alive" {
			last.Store(time.Now().Unix())
			w.WriteHeader(204)
			return
		}
		if path == "/api/sponsor" {
			w.Header().Set("Content-Type", "application/json")
			io.WriteString(w, "{}")
			return
		}
		if path == "/" {
			http.Redirect(w, r, "/zh-CN", 307)
			return
		}
		if !strings.Contains(path, ".") && !strings.Contains(path[1:], "/") {
			r.URL.Path = path + ".html"
		}
		files.ServeHTTP(w, r)
	})
	go func() {
		time.Sleep(350 * time.Millisecond)
		if os.Getenv("CUEWISE_TEST") == "" {
			launch()
		}
		for range time.Tick(time.Minute) {
			if time.Now().Unix()-last.Load() > 600 && active.Load() == 0 {
				srv.Close()
				return
			}
		}
	}()
	_ = srv.ListenAndServe()
}
