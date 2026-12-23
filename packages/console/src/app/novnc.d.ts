// The part of noVNC the console uses (it ships no types).
declare module "@novnc/novnc" {
  export default class RFB extends EventTarget {
    constructor(target: HTMLElement, url: string);
    viewOnly: boolean; scaleViewport: boolean; focusOnClick: boolean;
    disconnect(): void; focus(): void;
  }
}
