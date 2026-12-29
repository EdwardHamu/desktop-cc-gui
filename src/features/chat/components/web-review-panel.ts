import { useSyncExternalStore } from "react";

const panel = "[data-web-grant]";
const listeners = new Set<() => void>();
let observer: MutationObserver | undefined;

export function hasWebPanel(grantId: string) {
  return Array.from(document.querySelectorAll(panel)).some(node => node.getAttribute("data-web-grant") === grantId);
}

function containsPanel(nodes: NodeList) {
  return Array.from(nodes).some(node => node instanceof Element && (node.matches(panel) || node.querySelector(panel)));
}

// The panel can mount, close or change grants independently of a memoized history row.
// Share one observer and ignore unrelated DOM updates (including streaming text).
function subscribe(notify: () => void) {
  listeners.add(notify);
  if (!observer) {
    observer = new MutationObserver(records => {
      if (records.some(r => r.type === "attributes" || containsPanel(r.addedNodes) || containsPanel(r.removedNodes))) {
        listeners.forEach(listener => listener());
      }
    });
    observer.observe(document.body, { subtree: true, childList: true, attributeFilter: ["data-web-grant"] });
  }
  return () => {
    listeners.delete(notify);
    if (!listeners.size) {
      observer?.disconnect();
      observer = undefined;
    }
  };
}

export function useWebPanel(grantId: string) {
  return useSyncExternalStore(subscribe, () => hasWebPanel(grantId), () => false);
}
