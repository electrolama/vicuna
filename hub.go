package main

import (
	"sync"
	"time"
)

type event struct {
	InstanceID string        `json:"instanceId,omitempty"`
	SessionID  string        `json:"sessionId,omitempty"`
	Sessions   []sessionInfo `json:"sessions,omitempty"`
	Type       string        `json:"type"`
	Time       time.Time     `json:"time"`
	Direction  string        `json:"direction,omitempty"`
	Data       []byte        `json:"data,omitempty"`
	Status     *serialStatus `json:"status,omitempty"`
	Signals    *modemSignals `json:"signals,omitempty"`
	Message    string        `json:"message,omitempty"`
}

type hub struct {
	sessionID   string
	parent      *hub
	mu          sync.Mutex
	subscribers map[chan event]struct{}
}

func newHub() *hub {
	return &hub{subscribers: make(map[chan event]struct{})}
}

func (h *hub) subscribe() (<-chan event, func()) {
	ch := make(chan event, 128)
	h.mu.Lock()
	h.subscribers[ch] = struct{}{}
	h.mu.Unlock()

	return ch, func() {
		h.mu.Lock()
		if _, ok := h.subscribers[ch]; ok {
			delete(h.subscribers, ch)
			close(ch)
		}
		h.mu.Unlock()
	}
}

func (h *hub) publish(value event) {
	if h.sessionID != "" {
		value.SessionID = h.sessionID
	}
	if value.Time.IsZero() {
		value.Time = time.Now()
	}
	if h.parent != nil {
		h.parent.publish(value)
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	for ch := range h.subscribers {
		select {
		case ch <- value:
		default:
			// Force a fresh snapshot on reconnect instead of silently losing
			// session lifecycle or connection state behind a busy byte stream.
			delete(h.subscribers, ch)
			close(ch)
		}
	}
}
