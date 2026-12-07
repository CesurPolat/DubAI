import { Component, ElementRef, ViewChild, effect, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { NgIcon, provideIcons } from '@ng-icons/core';
import {
  matAutoAwesome,
  matCheck,
  matCheckCircle,
  matClose,
  matDeleteSweep,
  matDoneAll,
  matErrorOutline,
  matPublic,
  matSend,
  matStop
} from '@ng-icons/material-icons/baseline';
import { AiAgentStoreService, AgentChatMessage } from '../../../core/services/ai-agent-store.service';

@Component({
  selector: 'app-ai-agent-drawer',
  standalone: true,
  imports: [CommonModule, FormsModule, NgIcon],
  providers: [
    provideIcons({
      matAutoAwesome,
      matCheck,
      matCheckCircle,
      matClose,
      matDeleteSweep,
      matDoneAll,
      matErrorOutline,
      matPublic,
      matSend,
      matStop
    })
  ],
  templateUrl: './ai-agent-drawer.component.html'
})
export class AiAgentDrawerComponent {
  readonly agent = inject(AiAgentStoreService);
  readonly draft = signal<string>('');

  @ViewChild('scrollContainer') scrollContainer?: ElementRef<HTMLDivElement>;

  constructor() {
    effect(() => {
      // Auto-scroll when messages or live steps change
      this.agent.messages();
      this.agent.liveSteps();
      queueMicrotask(() => {
        const el = this.scrollContainer?.nativeElement;
        if (el) {
          el.scrollTop = el.scrollHeight;
        }
      });
    });
  }

  async onSend(): Promise<void> {
    const text = this.draft().trim();
    if (!text || this.agent.running()) return;
    this.draft.set('');
    await this.agent.sendMessage(text);
  }

  onKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void this.onSend();
    }
  }

  runQuickPrompt(prompt: string): void {
    if (this.agent.running()) return;
    void this.agent.sendMessage(prompt);
  }

  hasPendingEdits(msg: AgentChatMessage): boolean {
    return !!msg.proposedEdits?.some((e) => !e.applied);
  }

  pendingEditCount(msg: AgentChatMessage): number {
    return (msg.proposedEdits || []).filter((e) => !e.applied).length;
  }
}
