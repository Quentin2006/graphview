import { useEffect, useRef } from "react";

/** Open modals in mount order. Escape is handled by the last one only. */
const stack: Array<() => void> = [];

/** Close this modal on Escape, but only while it is the topmost one.
 *  Every modal listens on window, so without the stack the first-mounted
 *  listener would win and close the dialog behind the one the user sees. */
export function useEscapeClose(onClose: () => void) {
  const ref = useRef(onClose);
  ref.current = onClose;
  useEffect(() => {
    const entry = () => ref.current();
    stack.push(entry);
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || stack[stack.length - 1] !== entry) return;
      e.preventDefault();
      entry();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      const i = stack.indexOf(entry);
      if (i >= 0) stack.splice(i, 1);
    };
  }, []);
}
