import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import {
  createShellUiBridge,
  EmptyState,
  isEmbeddedHash,
  PaperToastProvider,
  UiBridgeProvider,
} from "@hikoo-core/ai-weaver-ui/react";
import { App } from "./App.js";

function syncEmbeddedClass(): void {
  document.documentElement.classList.toggle("is-embedded", isEmbeddedHash(window.location.hash));
}

syncEmbeddedClass();
window.addEventListener("hashchange", syncEmbeddedClass);

const bridge = createShellUiBridge();
const container = document.getElementById("app");

if (container) {
  createRoot(container).render(
    <StrictMode>
      <UiBridgeProvider
        bridge={bridge}
        fallback={
          <main className="written-root">
            <div className="written-empty-center">
              <EmptyState
                center
                title="未连接到宿主"
                text="请在 Hikoo 桌面壳中打开「如AI所书」。"
              />
            </div>
          </main>
        }
      >
        <PaperToastProvider>
          <App />
        </PaperToastProvider>
      </UiBridgeProvider>
    </StrictMode>,
  );
}
