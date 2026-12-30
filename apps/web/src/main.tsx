import "@fontsource/inter/400.css";
import "@fontsource/inter/500.css";
import "@fontsource/inter/600.css";
import "@fontsource/inter/700.css";
import "@fontsource/jetbrains-mono/400.css";
import "./index.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { PageGuard } from "./components/PageGuard";
import { ModeProvider } from "./mode";
import { installErrorReporting } from "./monitoring";

installErrorReporting();

// A passkey needs a name: browsers refuse one for an IP address, so a local copy opens under `localhost`.
if (window.location.hostname === "127.0.0.1") {
  window.location.replace(window.location.href.replace("127.0.0.1", "localhost"));
} else {
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <ModeProvider>
        <PageGuard>
          <App />
        </PageGuard>
      </ModeProvider>
    </StrictMode>,
  );
}
