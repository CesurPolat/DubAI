import { DOCUMENT } from '@angular/common';
import { Component, OnDestroy, inject, input, output, signal } from '@angular/core';

@Component({
  selector: 'app-panel-resizer',
  standalone: true,
  host: { '[class.horizontal]': 'orientation() === "horizontal"' },
  template: `
    <div
      class="splitter"
      [class.fuchsia]="accent() === 'fuchsia'"
      [class.dragging]="dragging()"
      role="separator"
      tabindex="0"
      [attr.aria-label]="ariaLabel()"
      [attr.aria-controls]="controls()"
      [attr.aria-orientation]="orientation()"
      [attr.aria-valuenow]="valueNow()"
      [attr.aria-valuemin]="valueMin()"
      [attr.aria-valuemax]="valueMax()"
      [title]="titleText()"
      (pointerdown)="startDrag($event)"
      (lostpointercapture)="endPointerDrag($event)"
      (dblclick)="resetDefault.emit()"
      (keydown)="onKeyDown($event)"
    ></div>
  `,
  styles: `
    :host {
      display: block;
      position: relative;
      z-index: 10;
      flex: 0 0 0;
    }

    .splitter {
      --splitter-accent: rgb(56 189 248 / 75%);
      position: absolute;
      inset: 0 -4px;
      display: grid;
      place-items: center;
      cursor: col-resize;
      touch-action: none;
    }

    .splitter.fuchsia {
      --splitter-accent: rgb(232 121 249 / 75%);
    }

    .splitter::before {
      content: '';
      width: 1px;
      height: 100%;
      background: rgb(255 255 255 / 7%);
      pointer-events: none;
    }

    :host(.horizontal) .splitter {
      inset: -4px 0;
      cursor: row-resize;
    }

    :host(.horizontal) .splitter::before {
      width: 100%;
      height: 1px;
    }

    .splitter:is(:hover, :focus-visible, .dragging)::before {
      width: 2px;
      background: var(--splitter-accent);
    }

    :host(.horizontal) .splitter:is(:hover, :focus-visible, .dragging)::before {
      width: 100%;
      height: 2px;
    }

    .splitter:focus-visible {
      outline: 1px solid var(--splitter-accent);
      outline-offset: -1px;
    }
  `,
})
export class PanelResizerComponent implements OnDestroy {
  readonly orientation = input.required<'vertical' | 'horizontal'>();
  readonly edge = input.required<'start' | 'end'>();
  readonly accent = input<'sky' | 'fuchsia'>('sky');
  readonly ariaLabel = input.required<string>();
  readonly controls = input.required<string>();
  readonly titleText = input.required<string>();
  readonly valueNow = input.required<number>();
  readonly valueMin = input.required<number>();
  readonly valueMax = input.required<number>();
  readonly sizeChange = output<number>();
  readonly resetDefault = output<void>();

  protected readonly dragging = signal(false);

  private readonly document = inject(DOCUMENT);
  private stopDrag?: () => void;
  private pointerId?: number;

  protected startDrag(event: PointerEvent): void {
    const window = this.document.defaultView;
    if (!window || !event.isPrimary || event.button !== 0 || this.stopDrag) return;

    event.preventDefault();
    const handle = event.currentTarget as HTMLElement;
    handle.focus({ preventScroll: true });

    const { style } = this.document.body;
    const { cursor, userSelect } = style;
    const horizontal = this.orientation() === 'horizontal';
    const startPosition = horizontal ? event.clientY : event.clientX;
    const startSize = this.valueNow();
    const direction = this.edge() === 'start' ? -1 : 1;
    const pointerId = event.pointerId;
    const listeners = new AbortController();

    this.pointerId = pointerId;
    this.dragging.set(true);
    style.cursor = horizontal ? 'row-resize' : 'col-resize';
    style.userSelect = 'none';

    this.stopDrag = () => {
      listeners.abort();
      this.stopDrag = undefined;
      this.pointerId = undefined;
      this.dragging.set(false);
      style.cursor = cursor;
      style.userSelect = userSelect;
      if (handle.hasPointerCapture?.(pointerId)) handle.releasePointerCapture(pointerId);
    };

    const options = { signal: listeners.signal };
    window.addEventListener('pointermove', (move) => {
      if (move.pointerId !== pointerId) return;
      move.preventDefault();
      const position = horizontal ? move.clientY : move.clientX;
      this.sizeChange.emit(startSize + (position - startPosition) * direction);
    }, options);
    window.addEventListener('pointerup', (up) => this.endPointerDrag(up), options);
    window.addEventListener('pointercancel', (cancel) => this.endPointerDrag(cancel), options);
    window.addEventListener('blur', () => this.stopDrag?.(), options);

    try {
      handle.setPointerCapture?.(pointerId);
    } catch {
      // Window listeners can still track the drag if pointer capture is unavailable.
    }
  }

  protected endPointerDrag(event: PointerEvent): void {
    if (event.pointerId === this.pointerId) this.stopDrag?.();
  }

  protected onKeyDown(event: KeyboardEvent): void {
    const horizontal = this.orientation() === 'horizontal';
    const back = horizontal ? 'ArrowUp' : 'ArrowLeft';
    const forward = horizontal ? 'ArrowDown' : 'ArrowRight';
    if (event.key !== 'Enter' && event.key !== back && event.key !== forward) return;

    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Enter') {
      this.resetDefault.emit();
      return;
    }

    const direction = (event.key === forward ? 1 : -1) * (this.edge() === 'start' ? -1 : 1);
    this.sizeChange.emit(this.valueNow() + direction * (event.shiftKey ? 48 : 16));
  }

  ngOnDestroy(): void {
    this.stopDrag?.();
  }
}