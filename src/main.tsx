import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app/App";
import { installPerformanceDebugSurface } from "./performance/performanceMarks";
import "./styles/tokens.css";
import "./styles/emergency.css";

/**
 * Entry point. `index.html` ships a static boot message inside `#root`; React
 * replaces it when it mounts. A missing mount point is reported in the body
 * because there is no other host for the message.
 */
const container = document.getElementById("root");
if (container === null) {
  document.body.textContent =
    "Application failed to start: the #root mount point is missing from index.html.";
  throw new Error("Missing #root mount point");
}

// Read-only `window.__floodPerf` (durations and counts only) for Playwright and release verification.
installPerformanceDebugSurface();
createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
