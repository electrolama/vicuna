"use strict";

// Reconcile a browser's visible panes without changing the server's sessions.
// Keep other panes in place when selecting a hidden tab or closing a session.
window.arrangePanes = function (previous, count, ids, active, selected, requestedPane = null) {
  const panes = Array.from({ length: count }, (_, i) => ids.includes(previous[i]) ? previous[i] : null);
  // The event stream can place a new session in the first vacancy before
  // the POST response identifies which empty pane the user clicked.
  if (selected && requestedPane !== null && panes[requestedPane] === null) {
    const assigned = panes.indexOf(selected);
    if (assigned >= 0) panes[assigned] = null;
    panes[requestedPane] = selected;
  }
  if (selected && !panes.includes(selected)) {
    const vacancy = panes.indexOf(null);
    const target = panes.indexOf(active);
    const replacement = target >= 0 ? target : count - 1;
    panes[vacancy >= 0 ? vacancy : replacement] = selected;
  }
  const remaining = ids.filter((id) => !panes.includes(id));
  return panes.map((id) => id ?? remaining.shift() ?? null);
};
