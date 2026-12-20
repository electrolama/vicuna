package main

import (
	"bufio"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"
)

func sessionTestAPI() (*apiServer, *fakeManager) {
	manager := &fakeManager{}
	api := newAPIServer(manager, newHub(), http.FS(fstest.MapFS{"index.html": {Data: []byte("ok")}}), defaultDeploymentConfig())
	api.sessions.createManager = func(*hub) managerAPI { return &fakeManager{} }
	return api, manager
}

func sessionRequest(t *testing.T, handler http.Handler, method, path, body string, want int) *httptest.ResponseRecorder {
	t.Helper()
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, httptest.NewRequest(method, path, strings.NewReader(body)))
	if w.Code != want {
		t.Fatalf("%s %s: got %d, want %d: %s", method, path, w.Code, want, w.Body.String())
	}
	return w
}

func TestSessionIsolationAndPortOwnership(t *testing.T) {
	api, first := sessionTestAPI()
	secondInfo := api.sessions.create()
	second := api.sessions.get(secondInfo.ID).manager.(*fakeManager)
	handler := api.routes()
	sessionRequest(t, handler, "POST", "/api/sessions/1/connect", `{"port":"COM7","baud":115200}`, 200)
	sessionRequest(t, handler, "POST", "/api/sessions/2/connect", `{"port":"COM7","baud":115200}`, 409)
	sessionRequest(t, handler, "POST", "/api/sessions/2/connect", `{"port":"COM8","baud":9600}`, 200)
	sessionRequest(t, handler, "POST", "/api/sessions/2/send", `{"encoding":"hex","data":"00 ff 80"}`, 200)
	sessionRequest(t, handler, "POST", "/api/sessions/2/hardware/control", `{"module":"generic-rs232","control":"dtr","value":false}`, 200)
	if len(first.writes) != 0 || first.dtr != nil || len(second.writes) != 1 || string(second.writes[0]) != "\x00\xff\x80" || second.dtr == nil || *second.dtr {
		t.Fatal("bytes or hardware controls escaped their session")
	}
	sessionRequest(t, handler, "POST", "/api/sessions/1/disconnect", `{}`, 200)
	if first.Status().Connected || !second.Status().Connected {
		t.Fatal("disconnect affected another session")
	}
	sessionRequest(t, handler, "DELETE", "/api/sessions/2", ``, 200)
	if second.Status().Connected {
		t.Fatal("closing a session left its port open")
	}
	sessionRequest(t, handler, "POST", "/api/sessions/2/connect", `{"port":"COM8"}`, 404)
	sessionRequest(t, handler, "POST", "/api/sessions/1/connect", `{"port":"COM8"}`, 200)
	api.sessions.closeAll()
	if first.Status().Connected {
		t.Fatal("shutdown left a session connected")
	}
}

func TestDisconnectReasonSurvivesSessionListChanges(t *testing.T) {
	events := newHub()
	manager := newSerialManager(events)
	registry := newSessionRegistry(manager, events)
	active := &connection{port: &statusTestPort{}, config: serialConfig{Port: "COM7"}}
	manager.current = active
	manager.failConnection(active, io.EOF)
	registry.create()
	if status := registry.snapshot()[0].Status; status.Connected || status.Error != io.EOF.Error() {
		t.Fatalf("lost disconnect reason after creating another session: %+v", status)
	}
	manager.Disconnect()
	if status := manager.Status(); status.Error != "" {
		t.Fatalf("explicit disconnect kept stale error: %+v", status)
	}
}

func TestConcurrentSessionConnectClaimsDeviceOnce(t *testing.T) {
	api, _ := sessionTestAPI()
	api.sessions.create()
	var wg sync.WaitGroup
	results := make(chan error, 2)
	for _, id := range []string{"1", "2"} {
		wg.Add(1)
		go func(id string) {
			defer wg.Done()
			results <- api.sessions.connect(api.sessions.get(id), serialConfig{Port: "COM7"})
		}(id)
	}
	wg.Wait()
	close(results)
	successes := 0
	for err := range results {
		if err == nil {
			successes++
		}
	}
	if successes != 1 {
		t.Fatalf("%d sessions claimed one device", successes)
	}
}

func TestSessionRenameAndEmptyWorkspace(t *testing.T) {
	api, _ := sessionTestAPI()
	handler := api.routes()
	sessionRequest(t, handler, "PATCH", "/api/sessions/1", `{"name":"Router"}`, 200)
	sessionRequest(t, handler, "PATCH", "/api/sessions/1", `{"name":" "}`, 400)
	if api.sessions.snapshot()[0].Name != "Router" {
		t.Fatal("rename not retained")
	}
	sessionRequest(t, handler, "DELETE", "/api/sessions/1", ``, 200)
	if len(api.sessions.snapshot()) != 0 {
		t.Fatal("last session was not removed")
	}
	sessionRequest(t, handler, "POST", "/api/send", `{"data":"old-client"}`, 404)
	response := sessionRequest(t, handler, "POST", "/api/sessions", `{}`, 201)
	var info sessionInfo
	if err := json.Unmarshal(response.Body.Bytes(), &info); err != nil {
		t.Fatal(err)
	}
	if info.ID == "1" {
		t.Fatal("deleted session ID reused")
	}
}

func TestStaleBrowserCannotControlReplacementConnection(t *testing.T) {
	api, manager := sessionTestAPI()
	handler := api.routes()
	const path = "/api/sessions/1"
	sessionRequest(t, handler, "POST", path+"/connect?hardware=pt1", `{"port":"COM7"}`, 200)
	first := api.sessions.snapshot()[0].Status
	if first.Hardware != "pt1" || first.ConnectionID == "" {
		t.Fatalf("reattaching would lose the profile or connection: %+v", first)
	}
	sessionRequest(t, handler, "POST", path+"/disconnect", "{}", 200)
	sessionRequest(t, handler, "POST", path+"/connect", `{"port":"COM8"}`, 200)
	for _, tc := range []struct{ method, action, header, value string }{
		{"POST", "/send", "X-Vicuna-Connection", first.ConnectionID},
		{"POST", "/hardware/control", "X-Vicuna-Connection", first.ConnectionID},
		{"POST", "/disconnect", "X-Vicuna-Connection", first.ConnectionID},
		{"DELETE", "", "X-Vicuna-Connection", "disconnected"},
		{"DELETE", "", "X-Vicuna-Instance", "old-process"},
	} {
		req := httptest.NewRequest(tc.method, path+tc.action, strings.NewReader(`{"data":"test"}`))
		req.Header.Set(tc.header, tc.value)
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, req)
		if response.Code != http.StatusConflict {
			t.Fatalf("stale %s %s: %d", tc.method, tc.action, response.Code)
		}
	}
	if len(manager.writes) != 0 || !manager.Status().Connected {
		t.Fatal("stale request reached replacement device")
	}
}

func TestSessionEventStreamRoutesBinaryAndReattaches(t *testing.T) {
	api, _ := sessionTestAPI()
	api.sessions.create()
	server := httptest.NewServer(api.routes())
	defer server.Close()
	client := &http.Client{Timeout: 3 * time.Second}
	for attempt := 0; attempt < 2; attempt++ {
		response, err := client.Get(server.URL + "/api/session-events")
		if err != nil {
			t.Fatal(err)
		}
		reader := bufio.NewReader(response.Body)
		read := func() event {
			t.Helper()
			line, err := reader.ReadString('\n')
			if err != nil {
				t.Fatal(err)
			}
			var value event
			if err := json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &value); err != nil {
				t.Fatal(err)
			}
			if _, err := reader.ReadString('\n'); err != nil {
				t.Fatal(err)
			}
			return value
		}
		initial := read()
		if initial.Type != "sessions" || len(initial.Sessions) != 2 {
			t.Fatalf("bad reconnect snapshot: %+v", initial)
		}
		for _, id := range []string{"2", "1"} {
			api.sessions.get(id).hub.publish(event{Type: "data", Direction: "rx", Data: []byte{0, 255, 128}})
			value := read()
			if value.SessionID != id || string(value.Data) != "\x00\xff\x80" {
				t.Fatalf("misrouted stream event: %+v", value)
			}
		}
		response.Body.Close()
	}
}

func TestSlowSubscriberIsClosedForResync(t *testing.T) {
	h := newHub()
	ch, unsubscribe := h.subscribe()
	defer unsubscribe()
	for i := 0; i < 129; i++ {
		h.publish(event{Type: "data"})
	}
	for i := 0; i < 128; i++ {
		<-ch
	}
	if _, open := <-ch; open {
		t.Fatal("slow subscriber must reconnect for a fresh snapshot")
	}
}
