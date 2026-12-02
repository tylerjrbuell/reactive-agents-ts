/**
 * Test-only DOMPurify environment. happy-dom's `NodeIterator` stops after a node is removed
 * mid-iteration (a real browser carries on), and DOMPurify removes nodes while it walks, so on
 * stock happy-dom a sanitiser pass silently leaves everything after the first removal untouched.
 * That would make the XSS tests pass or fail for the wrong reason. This gives happy-dom a
 * `createNodeIterator` with the browser's behaviour for removals: after the current node is
 * removed, iteration resumes at whatever now occupies its place (DOMPurify inserts clones of the
 * children of a dropped element there, and they must be visited).
 */
import createDOMPurify from "dompurify";
import { Window } from "happy-dom";

type DomPurifyWindow = Parameters<typeof createDOMPurify>[0];

const nextInOrder = (node: Node, root: Node): Node | null => {
  if (node.firstChild) return node.firstChild;
  return afterSubtree(node, root);
};

const afterSubtree = (node: Node, root: Node): Node | null => {
  let n: Node | null = node;
  while (n && n !== root) {
    if (n.nextSibling) return n.nextSibling;
    n = n.parentNode;
  }
  return null;
};

/** A NodeIterator over `root` that survives removal of the node it just returned. */
function liveNodeIterator(root: Node, whatToShow: number): { nextNode(): Node | null } {
  let started = false;
  let last: Node | null = null;
  let slot: { parent: Node; prev: Node | null } | null = null;
  const shows = (n: Node): boolean => (whatToShow & (1 << (n.nodeType - 1))) !== 0;
  return {
    nextNode(): Node | null {
      let cand: Node | null;
      if (!started) {
        started = true;
        cand = root;
      } else if (last === null) {
        cand = null;
      } else if (last !== root && !root.contains(last)) {
        // `last` was removed: resume where it stood.
        cand = slot ? (slot.prev ? slot.prev.nextSibling : slot.parent.firstChild) : null;
        if (!cand && slot) cand = afterSubtree(slot.parent, root);
      } else {
        cand = nextInOrder(last, root);
      }
      while (cand && !shows(cand)) cand = nextInOrder(cand, root);
      last = cand;
      slot = cand && cand.parentNode ? { parent: cand.parentNode, prev: cand.previousSibling } : null;
      return cand;
    },
  };
}

/** Windows stay referenced for the whole test run: happy-dom reports late load errors through them. */
const keep: Window[] = [];

/** A window that never fetches: the payloads under test name remote scripts, styles, frames and images. */
const offlineWindow = (): Window =>
  new Window({
    settings: {
      disableJavaScriptEvaluation: true,
      disableJavaScriptFileLoading: true,
      disableCSSFileLoading: true,
      disableIframePageLoading: true,
      handleDisabledFileLoadingAsSuccess: true,
    },
  });

/** A DOMPurify bound to a happy-dom window whose node iteration matches a browser's. */
export function browserLikePurify(): ReturnType<typeof createDOMPurify> {
  const win = offlineWindow();
  keep.push(win);
  // DOMPurify reads `createNodeIterator` off the window's document or off the template-content
  // document it prefers when present, so patch the prototype that defines it, not one instance.
  for (let proto: object | null = Object.getPrototypeOf(win.document); proto; proto = Object.getPrototypeOf(proto)) {
    if (Object.prototype.hasOwnProperty.call(proto, "createNodeIterator")) {
      Object.defineProperty(proto, "createNodeIterator", { value: liveNodeIterator, writable: true, configurable: true });
      break;
    }
  }
  if (!isWindowLike(win)) throw new Error("happy-dom window has no document");
  return createDOMPurify(win);
}

// happy-dom's classes are structurally close to the lib DOM types but not assignable; these runtime
// guards narrow them (no cast) so the one place that crosses the two type worlds is checked.
function isWindowLike(w: unknown): w is DomPurifyWindow {
  return typeof w === "object" && w !== null && "document" in w;
}
function isDomElement(e: unknown): e is HTMLElement {
  return typeof e === "object" && e !== null && "querySelector" in e && "innerHTML" in e;
}

const parseWindow = offlineWindow();

/** Parse rendered HTML into a detached element, to assert on elements and attributes rather than substrings. */
export function parseHtml(html: string): HTMLElement {
  const root = parseWindow.document.createElement("div");
  root.innerHTML = html;
  if (!isDomElement(root)) throw new Error("happy-dom element has no DOM surface");
  return root;
}
