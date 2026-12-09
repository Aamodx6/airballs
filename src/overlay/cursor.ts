const INTERACTIVE_SELECTOR =
  'a, button, input, select, textarea, summary, [role="button"], [role="link"], [role="slider"], [draggable="true"], [tabindex]:not([tabindex="-1"])';

export class VirtualCursor {
  private readonly el: HTMLDivElement;
  private readonly dotEl: HTMLDivElement;
  private x = 0;
  private y = 0;
  private visible = false;
  private isDragging = false;
  private isHoveringInteractive = false;
  private hoverTarget: Element | null = null;
  private activeTarget: Element | null = null;
  private dragSourceEl: Element | null = null;
  private dataTransfer: DataTransfer | null = null;
  private lastDispatchedX = -1;
  private lastDispatchedY = -1;
  private appearanceState: "idle" | "hover" | "drag" | "click" | null = null;
  private rafId: number | null = null;
  private pendingMove: { nx: number; ny: number; isDrag: boolean } | null = null;
  private lastShortsScrollAt = 0;
  private shortsScrollAccum = 0;

  constructor() {
    document.querySelectorAll("#airballs-virtual-cursor").forEach((node) => node.remove());

    this.el = document.createElement("div");
    this.el.id = "airballs-virtual-cursor";
    Object.assign(this.el.style, {
      position: "fixed",
      top: "0px",
      left: "0px",
      width: "26px",
      height: "26px",
      marginLeft: "-13px",
      marginTop: "-13px",
      borderRadius: "9999px",
      backgroundColor: "rgba(255, 255, 255, 0.12)",
      border: "2px solid #ffffff",
      boxShadow: "0 0 6px rgba(0, 0, 0, 0.65), inset 0 0 4px rgba(0, 0, 0, 0.25)",
      pointerEvents: "none",
      willChange: "transform",
      zIndex: "2147483647",
      transform: "translate3d(-100px, -100px, 0) scale(1)",
      transition: "opacity 120ms ease-out",
      opacity: "0",
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      boxSizing: "border-box",
    });

    this.dotEl = document.createElement("div");
    Object.assign(this.dotEl.style, {
      width: "8px",
      height: "8px",
      borderRadius: "9999px",
      backgroundColor: "#ffffff",
      border: "1.5px solid #ffffff",
      boxShadow: "0 0 4px rgba(0, 0, 0, 0.65)",
      pointerEvents: "none",
      boxSizing: "border-box",
    });
    this.el.appendChild(this.dotEl);

    this.ensureMounted();
  }

  public setVisible(visible: boolean): void {
    this.ensureMounted();
    this.visible = visible;
    this.el.style.opacity = visible ? "1" : "0";
    if (!visible && this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
      this.pendingMove = null;
    }
  }

  /** Accepts normalized [0..1] viewport coordinates */
  public moveNormalized(nx: number, ny: number): void {
    this.scheduleMove(nx, ny, false);
  }

  public click(): void {
    this.flushPendingMove();
    this.ensureMounted();
    this.appearanceState = "click";
    this.applyAppearance(0.72);
    window.setTimeout(() => {
      this.appearanceState = null;
      this.applyAppearance(this.isHoveringInteractive ? 1.15 : 1);
    }, 130);

    const target = this.getTargetElement();
    if (!target || target === this.el) return;

    this.dispatchPointerAndMouse("pointerdown", "mousedown", target, 1, 0, 1);
    this.dispatchPointerAndMouse("pointerup", "mouseup", target, 0, 0, 1);

    const clickTarget =
      target instanceof HTMLElement
        ? target
        : (target.closest("a, button, [role='button']") ?? target);
    clickTarget.dispatchEvent(new MouseEvent("click", this.createMouseInit(0, 0, 1)));

    if (clickTarget instanceof HTMLElement && typeof clickTarget.focus === "function") {
      clickTarget.focus({ preventScroll: true });
    }
  }

  public startDrag(nx: number, ny: number): void {
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
      this.pendingMove = null;
    }
    this.isDragging = true;
    this.updatePosition(nx, ny);
    this.applyAppearance(0.86);

    const target = this.getTargetElement();
    this.activeTarget = target;
    if (!target) return;

    this.dispatchPointerAndMouse("pointerdown", "mousedown", target, 1, 0, 1);

    // Support HTML5 draggable elements
    const draggable = target.closest('[draggable="true"]');
    if (draggable) {
      this.dragSourceEl = draggable;
      this.dataTransfer = typeof DataTransfer !== "undefined" ? new DataTransfer() : null;
      draggable.dispatchEvent(
        new DragEvent("dragstart", {
          bubbles: true,
          cancelable: true,
          clientX: this.x,
          clientY: this.y,
          dataTransfer: this.dataTransfer,
        })
      );
    }
  }

  public moveDrag(nx: number, ny: number): void {
    this.scheduleMove(nx, ny, true);
  }

  private scheduleMove(nx: number, ny: number, isDrag: boolean): void {
    // Update cursor transform immediately on GPU compositor layer for zero visual lag
    this.updatePosition(nx, ny);
    const scale = this.isDragging || isDrag ? 0.86 : this.isHoveringInteractive ? 1.15 : 1;
    this.el.style.transform = `translate3d(${this.x.toFixed(1)}px, ${this.y.toFixed(1)}px, 0) scale(${scale})`;

    this.pendingMove = { nx, ny, isDrag };
    if (this.rafId !== null) return;
    this.rafId = window.requestAnimationFrame(() => {
      this.rafId = null;
      this.flushPendingMove();
    });
  }

  private flushPendingMove(): void {
    const move = this.pendingMove;
    if (!move) return;
    this.pendingMove = null;
    if (move.isDrag) {
      this.performDragMove(move.nx, move.ny);
    } else {
      this.updatePosition(move.nx, move.ny);
      this.applyAppearance(this.isDragging ? 0.86 : this.isHoveringInteractive ? 1.15 : 1);
      this.dispatchMove(this.isDragging ? 1 : 0);
    }
  }

  private performDragMove(nx: number, ny: number): void {
    this.updatePosition(nx, ny);
    this.applyAppearance(0.86);

    const hitTarget = this.getTargetElement();
    const moveTarget = this.activeTarget ?? hitTarget;
    if (moveTarget) {
      this.dispatchPointerAndMouse("pointermove", "mousemove", moveTarget, 1, 0);
    }

    if (this.dragSourceEl && hitTarget) {
      hitTarget.dispatchEvent(
        new DragEvent("dragenter", {
          bubbles: true,
          cancelable: true,
          clientX: this.x,
          clientY: this.y,
          dataTransfer: this.dataTransfer,
        })
      );
      hitTarget.dispatchEvent(
        new DragEvent("dragover", {
          bubbles: true,
          cancelable: true,
          clientX: this.x,
          clientY: this.y,
          dataTransfer: this.dataTransfer,
        })
      );
    }
  }

  public endDrag(): void {
    const wasDragging = this.isDragging;
    this.isDragging = false;
    this.applyAppearance(this.isHoveringInteractive ? 1.15 : 1);

    const hitTarget = this.getTargetElement();
    const target = this.activeTarget ?? hitTarget;
    this.activeTarget = null;

    if (wasDragging && this.dragSourceEl) {
      if (hitTarget) {
        hitTarget.dispatchEvent(
          new DragEvent("drop", {
            bubbles: true,
            cancelable: true,
            clientX: this.x,
            clientY: this.y,
            dataTransfer: this.dataTransfer,
          })
        );
      }
      this.dragSourceEl.dispatchEvent(
        new DragEvent("dragend", {
          bubbles: true,
          cancelable: true,
          clientX: this.x,
          clientY: this.y,
          dataTransfer: this.dataTransfer,
        })
      );
      this.dragSourceEl = null;
      this.dataTransfer = null;
    }

    if (!target) return;
    this.dispatchPointerAndMouse("pointerup", "mouseup", target, 0, 0, 1);
  }

  public scroll(dx: number, dy: number): void {
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) return;

    const activeShort = document.querySelector("ytd-reel-video-renderer[is-active]");
    if (activeShort) {
      this.shortsScrollAccum += dy;
      const now = performance.now();
      if (Math.abs(this.shortsScrollAccum) >= 24 && now - this.lastShortsScrollAt >= 450) {
        const stepDy = this.shortsScrollAccum > 0 ? 120 : -120;
        this.shortsScrollAccum = 0;
        this.lastShortsScrollAt = now;
        activeShort.dispatchEvent(
          new WheelEvent("wheel", {
            deltaX: 0,
            deltaY: stepDy,
            deltaMode: WheelEvent.DOM_DELTA_PIXEL,
            clientX: this.x,
            clientY: this.y,
            view: window,
            bubbles: true,
            cancelable: true,
            composed: true,
          })
        );
      }
      return;
    }

    const target = this.getTargetElement();
    if (target) {
      const wheelEvent = new WheelEvent("wheel", {
        deltaX: dx,
        deltaY: dy,
        deltaMode: WheelEvent.DOM_DELTA_PIXEL,
        clientX: this.x,
        clientY: this.y,
        view: window,
        bubbles: true,
        cancelable: true,
        composed: true,
      });
      const notCanceled = target.dispatchEvent(wheelEvent);
      if (!notCanceled) return;

      let el: Element | null = target;
      while (el && el !== document.documentElement && el !== document.body) {
        const hasScrollableY = Math.abs(dy) > 0.5 && el.scrollHeight > el.clientHeight + 1;
        const hasScrollableX = Math.abs(dx) > 0.5 && el.scrollWidth > el.clientWidth + 1;

        if (hasScrollableY || hasScrollableX) {
          const style = window.getComputedStyle(el);
          const canScrollY =
            hasScrollableY &&
            (style.overflowY === "auto" || style.overflowY === "scroll" || style.overflowY === "overlay");
          const canScrollX =
            hasScrollableX &&
            (style.overflowX === "auto" || style.overflowX === "scroll" || style.overflowX === "overlay");

          if (canScrollY || canScrollX) {
            const prevTop = el.scrollTop;
            const prevLeft = el.scrollLeft;
            el.scrollBy({ left: dx, top: dy, behavior: "instant" as ScrollBehavior });
            if (el.scrollTop !== prevTop || el.scrollLeft !== prevLeft) {
              return;
            }
          }
        }
        el = el.parentElement;
      }
    }

    window.scrollBy({ left: dx, top: dy, behavior: "instant" as ScrollBehavior });
  }

  public destroy(): void {
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.pendingMove = null;
    this.el.remove();
  }

  private ensureMounted(): void {
    const host = document.fullscreenElement ?? document.documentElement;
    if (host && this.el.parentElement !== host) {
      host.appendChild(this.el);
    }
  }

  private updatePosition(nx: number, ny: number): void {
    this.ensureMounted();
    const clampedX = Math.max(0, Math.min(1, nx));
    const clampedY = Math.max(0, Math.min(1, ny));

    this.x = Math.min(Math.max(0, window.innerWidth - 1), clampedX * window.innerWidth);
    this.y = Math.min(Math.max(0, window.innerHeight - 1), clampedY * window.innerHeight);

    if (!this.visible) {
      this.setVisible(true);
    }
  }

  private applyAppearance(scale: number): void {
    this.el.style.transform = `translate3d(${this.x.toFixed(1)}px, ${this.y.toFixed(1)}px, 0) scale(${scale})`;

    const nextState = this.isDragging
      ? "drag"
      : this.isHoveringInteractive
        ? "hover"
        : "idle";
    if (this.appearanceState === nextState) return;
    this.appearanceState = nextState;

    if (nextState === "drag") {
      this.el.style.backgroundColor = "rgba(74, 222, 128, 0.28)";
      this.el.style.boxShadow = "0 0 10px rgba(74, 222, 128, 0.85), 0 0 6px rgba(0, 0, 0, 0.65)";
      this.dotEl.style.backgroundColor = "#4ade80";
    } else if (nextState === "hover") {
      this.el.style.backgroundColor = "rgba(56, 189, 248, 0.22)";
      this.el.style.boxShadow = "0 0 8px rgba(56, 189, 248, 0.75), 0 0 6px rgba(0, 0, 0, 0.65)";
      this.dotEl.style.backgroundColor = "#38bdf8";
    } else {
      this.el.style.backgroundColor = "rgba(255, 255, 255, 0.12)";
      this.el.style.boxShadow = "0 0 6px rgba(0, 0, 0, 0.65), inset 0 0 4px rgba(0, 0, 0, 0.25)";
      this.dotEl.style.backgroundColor = "#ffffff";
    }
  }

  private dispatchMove(buttons: number): void {
    if (
      Math.abs(this.x - this.lastDispatchedX) < 0.5 &&
      Math.abs(this.y - this.lastDispatchedY) < 0.5
    ) {
      return;
    }
    this.lastDispatchedX = this.x;
    this.lastDispatchedY = this.y;

    const target = this.getTargetElement();

    if (target !== this.hoverTarget) {
      if (this.hoverTarget) {
        this.dispatchPointerAndMouse("pointerout", "mouseout", this.hoverTarget, buttons, 0);
      }
      this.hoverTarget = target;
      this.isHoveringInteractive = Boolean(target?.closest(INTERACTIVE_SELECTOR));
      if (target) {
        this.dispatchPointerAndMouse("pointerover", "mouseover", target, buttons, 0);
      }
    }

    if (!target) return;
    this.dispatchPointerAndMouse("pointermove", "mousemove", target, buttons, 0);
  }

  private createMouseInit(buttons: number, button: number, detail = 0): MouseEventInit {
    return {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: this.x,
      clientY: this.y,
      screenX: window.screenX + this.x,
      screenY: window.screenY + this.y,
      buttons,
      button,
      detail,
    };
  }

  private dispatchPointerAndMouse(
    pointerType: string,
    mouseType: string,
    target: Element,
    buttons: number,
    button: number,
    detail = 0
  ): void {
    const mouseInit = this.createMouseInit(buttons, button, detail);
    if (typeof PointerEvent !== "undefined") {
      target.dispatchEvent(
        new PointerEvent(pointerType, {
          ...mouseInit,
          pointerId: 1,
          pointerType: "mouse",
          isPrimary: true,
          width: 1,
          height: 1,
          pressure: buttons > 0 ? 0.5 : 0,
        })
      );
    }
    target.dispatchEvent(new MouseEvent(mouseType, mouseInit));
  }

  private getTargetElement(): Element | null {
    // Cursor has pointer-events: none, so elementFromPoint hits the underlying page element without toggling display
    let hit = document.elementFromPoint(this.x, this.y);
    while (hit && hit.shadowRoot) {
      const inner = hit.shadowRoot.elementFromPoint(this.x, this.y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    return hit;
  }
}
