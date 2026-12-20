package main

import (
	"crypto/rand"
	"errors"
	"fmt"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"unicode/utf8"
)

// Sessions live until explicitly closed or the application exits. Browser
// connections never own serial handles.
type serialSession struct {
	mu       sync.Mutex // serialize operations with deletion
	id, name string
	manager  managerAPI
	hardware *hardwareRegistry
	hub      *hub
	closed   bool
}

type sessionInfo struct {
	ID     string       `json:"id"`
	Name   string       `json:"name"`
	Status serialStatus `json:"status"`
}

type sessionRegistry struct {
	instanceID    string
	mu            sync.Mutex
	connectMu     sync.Mutex // atomic device ownership check and open
	next          uint64
	sessions      map[string]*serialSession
	events        *hub
	createManager func(*hub) managerAPI
}

func newSessionRegistry(manager managerAPI, events *hub) *sessionRegistry {
	r := &sessionRegistry{
		instanceID:    rand.Text(),
		sessions:      make(map[string]*serialSession),
		events:        newHub(),
		createManager: func(h *hub) managerAPI { return newSerialManager(h) },
	}
	r.add(manager, events)
	return r
}

// Called during initialization or under r.mu.
func (r *sessionRegistry) add(manager managerAPI, h *hub) *serialSession {
	r.next++
	id := strconv.FormatUint(r.next, 10)
	h.sessionID, h.parent = id, r.events
	s := &serialSession{id: id, name: "Session " + id, hub: h, manager: manager, hardware: newHardwareRegistry(manager)}
	r.sessions[id] = s
	return s
}

func (r *sessionRegistry) snapshot() []sessionInfo {
	r.mu.Lock()
	defer r.mu.Unlock()
	result := make([]sessionInfo, 0, len(r.sessions))
	for _, s := range r.sessions {
		result = append(result, sessionInfo{ID: s.id, Name: s.name, Status: s.manager.Status()})
	}
	sort.Slice(result, func(i, j int) bool {
		return naturalPortLess(result[i].ID, result[j].ID)
	})
	return result
}

func (r *sessionRegistry) changed() {
	// The stream takes a fresh snapshot when delivering this notification so
	// concurrent create/delete operations cannot replay an obsolete tab list.
	r.events.publish(event{Type: "sessions"})
}

func (r *sessionRegistry) create() sessionInfo {
	r.mu.Lock()
	h := newHub()
	s := r.add(r.createManager(h), h)
	info := sessionInfo{ID: s.id, Name: s.name, Status: s.manager.Status()}
	r.mu.Unlock()
	r.changed()
	return info
}

func (r *sessionRegistry) get(id string) *serialSession {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.sessions[id]
}

func (r *sessionRegistry) connect(s *serialSession, config serialConfig) error {
	r.connectMu.Lock()
	defer r.connectMu.Unlock()
	for _, other := range r.snapshot() {
		if other.ID != s.id && other.Status.Connected && other.Status.Config != nil && samePortName(other.Status.Config.Port, strings.TrimSpace(config.Port)) {
			return fmt.Errorf("%s is already connected in %s", config.Port, other.Name)
		}
	}
	if s.manager.Status().Connected {
		return errors.New("disconnect this session before changing its connection")
	}
	config.connectionID = rand.Text()
	return s.manager.Connect(config)
}

func (r *sessionRegistry) closeAll() {
	for _, info := range r.snapshot() {
		if s := r.get(info.ID); s != nil {
			s.mu.Lock()
			s.closed = true
			s.manager.Disconnect()
			s.mu.Unlock()
		}
	}
}

func (s *apiServer) handleSessions(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodPost {
		writeJSON(w, http.StatusCreated, s.sessions.create())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"sessions": s.sessions.snapshot()})
}

func (s *apiServer) handleSession(w http.ResponseWriter, r *http.Request) {
	// Legacy endpoints always address the original session.
	id := r.PathValue("id")
	if id == "" {
		id = "1"
	}
	session := s.sessions.get(id)
	if session == nil {
		writeError(w, http.StatusNotFound, errors.New("session no longer exists"))
		return
	}
	session.mu.Lock()
	defer session.mu.Unlock()
	if session.closed {
		writeError(w, http.StatusNotFound, errors.New("session no longer exists"))
		return
	}
	// Browser actions are conditional on the exact device the user saw,
	// including a close initiated while another window was connecting.
	if expected := r.Header.Get("X-Vicuna-Connection"); expected != "" {
		current := session.manager.Status().ConnectionID
		if current == "" {
			current = "disconnected"
		}
		if expected != current {
			writeError(w, http.StatusConflict, errors.New("the connection changed in another window. Check the device and try again"))
			return
		}
	}
	if r.Method == http.MethodDelete {
		session.closed = true
		session.manager.Disconnect()
		s.sessions.mu.Lock()
		delete(s.sessions.sessions, id)
		s.sessions.mu.Unlock()
		s.sessions.changed()
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
		return
	}
	if r.Method == http.MethodPatch {
		var value struct {
			Name string `json:"name"`
		}
		if err := readJSON(r, &value); err != nil {
			writeError(w, http.StatusBadRequest, err)
			return
		}
		value.Name = strings.TrimSpace(value.Name)
		if value.Name == "" || utf8.RuneCountInString(value.Name) > 80 {
			writeError(w, http.StatusBadRequest, errors.New("name must contain 1 to 80 characters"))
			return
		}
		s.sessions.mu.Lock()
		session.name = value.Name
		s.sessions.mu.Unlock()
		s.sessions.changed()
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
		return
	}
	action := r.PathValue("action")
	if action == "" {
		action = strings.TrimPrefix(r.URL.Path, "/api/")
	}
	switch r.Method + " " + action {
	case "GET status":
		session.handleStatus(w, r)
	case "GET signals":
		session.handleSignals(w, r)
	case "POST connect":
		var config serialConfig
		if err := readJSON(r, &config); err != nil {
			writeError(w, http.StatusBadRequest, err)
			return
		}
		config.hardware = r.URL.Query().Get("hardware")
		if config.hardware == "" {
			config.hardware = s.config.Hardware
		}
		if !knownHardwareModule(config.hardware) {
			writeError(w, http.StatusBadRequest, errors.New("unknown hardware profile"))
			return
		}
		if err := s.sessions.connect(session, config); err != nil {
			writeError(w, http.StatusConflict, err)
			return
		}
		session.handleStatus(w, r)
	case "POST disconnect":
		session.handleDisconnect(w, r)
	case "POST send":
		session.handleSend(w, r)
	case "POST control":
		session.handleControl(w, r)
	case "POST hardware/control":
		session.handleHardwareControl(w, r)
	default:
		writeError(w, http.StatusNotFound, errors.New("unknown session action"))
	}
}
