import { NgClass } from '@angular/common';
import { Component, TemplateRef, ViewChild, computed, inject, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { TranslatePipe } from '@ngx-translate/core';
import { ElectronBridgeService } from '../../../core/services/electron-bridge.service';
import { I18nService } from '../../../core/services/i18n.service';
import type { TranslationRule } from '../../../../../electron/services/config.service';
import trCatalog from '../../../core/i18n/tr.json';

@Component({
  selector: 'app-settings-translation-rules',
  standalone: true,
  imports: [NgClass, TranslatePipe, FormsModule],
  templateUrl: './settings-translation-rules.component.html'
})
export class SettingsTranslationRulesComponent {
  @ViewChild('content', { static: true }) readonly content!: TemplateRef<unknown>;

  private readonly bridge = inject(ElectronBridgeService);
  private readonly i18n = inject(I18nService);

  readonly feedback = output<string>();
  readonly errorFeedback = output<string>();

  readonly translationRules = signal<TranslationRule[]>([]);
  readonly expandedRuleId = signal<string | null>(null);
  readonly addingRule = signal<boolean>(false);
  newRuleTitle = '';
  newRuleDescription = '';
  newRulePrompt = '';

  readonly enabledRulesCount = computed<number>(
    () => this.translationRules().filter((r) => r.enabled).length
  );

  async loadTranslationRules(): Promise<void> {
    try {
      const rules = await this.bridge.getTranslationRules();
      this.translationRules.set(rules);
    } catch {
      // ignore
    }
  }

  async toggleTranslationRule(ruleId: string): Promise<void> {
    const next = this.translationRules().map((r) =>
      r.id === ruleId ? { ...r, enabled: !r.enabled } : r
    );
    const saved = await this.bridge.saveTranslationRules(next);
    this.translationRules.set(saved);
    const toggled = saved.find((r) => r.id === ruleId);
    if (toggled) {
      const title = this.ruleText(toggled, 'title');
      this.feedback.emit(this.i18n.instant(toggled.enabled ? 'settings.feedback.ruleEnabled' : 'settings.feedback.ruleDisabled', { title }));
    }
  }

  toggleRuleEditor(ruleId: string): void {
    this.expandedRuleId.set(this.expandedRuleId() === ruleId ? null : ruleId);
  }

  async saveRuleEdit(ruleId: string, promptText: string): Promise<void> {
    const trimmed = promptText.trim();
    if (!trimmed) {
      this.errorFeedback.emit(this.i18n.instant('settings.feedback.ruleTextCannotBeEmpty'));
      return;
    }
    const next = this.translationRules().map((r) =>
      r.id === ruleId ? { ...r, promptText: trimmed } : r
    );
    const saved = await this.bridge.saveTranslationRules(next);
    this.translationRules.set(saved);
    this.expandedRuleId.set(null);
    this.feedback.emit(this.i18n.instant('settings.feedback.translationRuleUpdated'));
  }

  async addCustomRule(): Promise<void> {
    const title = this.newRuleTitle.trim();
    const promptText = this.newRulePrompt.trim();
    if (!title || !promptText) {
      this.errorFeedback.emit(this.i18n.instant('settings.feedback.ruleTitleAndInstructionsAreRequired'));
      return;
    }
    const newRule: TranslationRule = {
      id: `custom-${Date.now()}`,
      title,
      description: this.newRuleDescription.trim(),
      promptText,
      enabled: true,
      builtIn: false
    };
    const saved = await this.bridge.saveTranslationRules([...this.translationRules(), newRule]);
    this.translationRules.set(saved);
    this.newRuleTitle = '';
    this.newRuleDescription = '';
    this.newRulePrompt = '';
    this.addingRule.set(false);
    this.feedback.emit(this.i18n.instant('settings.feedback.addedRule', { title }));
  }

  async deleteCustomRule(ruleId: string): Promise<void> {
    const next = this.translationRules().filter((r) => r.id !== ruleId);
    const saved = await this.bridge.saveTranslationRules(next);
    this.translationRules.set(saved);
    if (this.expandedRuleId() === ruleId) this.expandedRuleId.set(null);
    this.feedback.emit(this.i18n.instant('settings.feedback.customRuleDeleted'));
  }

  async resetRulesToDefault(): Promise<void> {
    const defaults = await this.bridge.resetTranslationRules();
    this.translationRules.set(defaults);
    this.expandedRuleId.set(null);
    this.feedback.emit(this.i18n.instant('settings.feedback.translationRulesResetToDefaults'));
  }

  ruleText(rule: TranslationRule, field: 'title' | 'description'): string {
    const builtInRules: Partial<Record<string, { title: string; description: string }>> = trCatalog.settings.builtInRules;
    const defaults = builtInRules[rule.id];
    return rule.builtIn && defaults && rule[field] === defaults[field]
      ? this.i18n.instant('settings.builtInRules.' + rule.id + '.' + field)
      : rule[field];
  }
}
