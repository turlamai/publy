// Plugin settings for local formatting and optional draft delivery.
import { App, Setting, PluginSettingTab, Notice, requestUrl, requireApiVersion, type SettingDefinitionRender } from "obsidian";
import type PublyPlugin from "./main.js";
import { t, setLanguage } from "./i18n.js";
import { availableArticleThemes } from "./article-themes.js";

export class PublySettingTab extends PluginSettingTab {
  plugin: PublyPlugin;
  private legacyCleanup: (() => void)[] = [];

  constructor(app: App, plugin: PublyPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    this.hide();
    this.containerEl.empty();
    for (const definition of this.getSettingDefinitions()) {
      if (definition.searchable === false) {
        definition.renderIntro?.(this.containerEl);
        continue;
      }
      const row = new Setting(this.containerEl).setName(definition.name);
      if (definition.desc) row.setDesc(definition.desc);
      const cleanup = definition.render(row);
      if (cleanup) this.legacyCleanup.push(cleanup);
    }
  }

  hide(): void {
    for (const cleanup of this.legacyCleanup.splice(0)) cleanup();
  }

  getSettingDefinitions(): PublySettingDefinition[] {
    return [
      {
        name: t("setLang"),
        desc: t("setLangDesc"),
        render: (row) => {
          row.addDropdown((drop) => drop
            .addOptions({ auto: t("langAuto"), zh: "中文", en: "English" })
            .setValue(this.plugin.settings.lang ?? "auto")
            .onChange(async (value) => {
              if (value !== "auto" && value !== "zh" && value !== "en") return;
              this.plugin.settings.lang = value;
              setLanguage(value);
              await this.plugin.saveSettings();
              new Notice(t("langReload"), 6000);
              if (requireApiVersion("1.13.0")) this.update();
              else this.display();
            }));
        },
      },
      {
        name: t("setAutoPreview"),
        desc: t("setAutoPreviewDesc"),
        render: (row) => {
          row.addToggle((toggle) => toggle.setValue(this.plugin.settings.autoPreview ?? false).onChange(async (value) => {
            this.plugin.settings.autoPreview = value;
            await this.plugin.saveSettings();
            if (value) void this.plugin.previewCurrentNote();
          }));
        },
      },
      {
        name: "",
        searchable: false,
        render: (row) => this.renderIntro(row.settingEl),
        renderIntro: (container) => this.renderIntro(container),
      },
      this.textSetting("server", t("setServer"), t("setServerDesc"), "https://…"),
      this.textSetting("apiKey", t("setKey"), t("setKeyDesc"), "publy_…"),
      {
        name: t("setAccount"),
        desc: t("setAccountDesc"),
        render: (row) => {
          let active = true;
          void this.renderAccounts(row, () => active);
          return () => { active = false; };
        },
      },
      this.textSetting("mediaDir", t("setMedia"), t("setMediaDesc"), t("setMediaPlaceholder")),
      {
        name: t("setTheme"),
        desc: t("setThemeDesc"),
        render: (row) => {
          row.addDropdown((drop) => {
            for (const [id, label] of Object.entries(availableArticleThemes())) drop.addOption(id, label);
            drop.setValue(this.plugin.settings.theme || "claude")
              .onChange(async (value) => {
                this.plugin.settings.theme = value;
                await this.plugin.saveSettings();
                if (this.plugin.app.workspace.getActiveFile()) void this.plugin.previewCurrentNote();
              });
          });
        },
      },
      {
        name: t("setConn"),
        desc: t("setConnDesc"),
        render: (row) => {
          const result = row.settingEl.createDiv({ cls: "publy-conn-result" });
          row.addButton((button) => button.setButtonText(t("btnTest")).setCta().onClick(() => {
            void this.testConnection(result);
          }));
        },
      },
    ];
  }

  private renderIntro(container: HTMLElement): void {
    const intro = container.createDiv({ cls: "publy-settings-intro" });
    intro.createDiv({ text: t("introFree") });
    intro.createDiv({ text: t("introHosted") });
    intro.createDiv({ text: t("introSelfHosted") });
    const links = intro.createDiv({ cls: "publy-settings-intro-links" });
    const mkLink = (text: string, url: string) => {
      links.createEl("a", { text, href: url, attr: { target: "_blank", rel: "noopener noreferrer" } });
    };
    mkLink(t("hostedLink"), "https://publy.jrtx.site/hosted.html");
    mkLink(t("selfHostedLink"), t("selfHostedUrl"));
    mkLink(t("guideLink"), "https://publy.jrtx.site/wechat.html");
  }

  private textSetting(key: "server" | "apiKey" | "mediaDir", name: string, desc: string, placeholder: string): PublySettingDefinition {
    return {
      name,
      desc,
      render: (row) => {
        row.addText((text) => {
          if (key === "apiKey") text.inputEl.type = "password";
          text.setPlaceholder(placeholder).setValue(this.plugin.settings[key]).onChange(async (value) => {
            this.plugin.settings[key] = value.trim();
            await this.plugin.saveSettings();
          });
        });
      },
    };
  }

  private async renderAccounts(row: Setting, active: () => boolean): Promise<void> {
    const { server, apiKey } = this.plugin.settings;
    try {
      const response = await this.plugin.apiGet<{ accounts?: { name: string }[] }>("/v1/accounts");
      if (!active()) return;
      if (server !== this.plugin.settings.server || apiKey !== this.plugin.settings.apiKey) {
        this.renderAccountFallback(row);
        return;
      }
      const names = (response.accounts ?? []).map((account) => account.name);
      if (!names.length) throw new Error("no accounts");
      const account = names.includes(this.plugin.settings.account) ? this.plugin.settings.account : names[0];
      row.addDropdown((drop) => {
        for (const name of names) drop.addOption(name, name);
        drop.setValue(account).onChange(async (value) => {
          this.plugin.settings.account = value;
          await this.plugin.saveSettings();
        });
      });
      if (this.plugin.settings.account !== account) {
        this.plugin.settings.account = account;
        await this.plugin.saveSettings();
      }
    } catch {
      if (!active()) return;
      this.renderAccountFallback(row);
    }
  }

  private renderAccountFallback(row: Setting): void {
    row.addText((text) => text.setPlaceholder(t("setAccountFallback"))
      .setValue(this.plugin.settings.account)
      .onChange(async (value) => {
        this.plugin.settings.account = value.trim();
        await this.plugin.saveSettings();
      }));
  }

  private async testConnection(resultEl: HTMLElement): Promise<void> {
    const s = this.plugin.settings;
    resultEl.setText(t("testing"));
    let base: URL;
    try {
      base = new URL(s.server);
    } catch {
      resultEl.setText(t("badServerUrl"));
      return;
    }
    if (!s.apiKey) {
      resultEl.setText(t("needKey"));
      return;
    }
    try {
      const health = await requestUrl({ url: new URL("/health", base).toString(), method: "GET" });
      if ((health.json as { status?: string } | null)?.status !== "ok") throw new Error(t("healthBad"));
      const quota = await requestUrl({
        url: new URL("/v1/quota", base).toString(),
        method: "GET",
        headers: { "x-api-key": s.apiKey },
      });
      if (quota.status === 401 || quota.status === 403) {
        resultEl.setText(t("keyInvalid", { code: quota.status }));
        return;
      }
      const q = quota.json as { plan?: string; used?: number; limit?: number; admin?: boolean; unlimited?: boolean };
      const usage = q.admin ? t("planAdmin") : t("planUsage", { plan: q.plan ?? "?", used: q.used ?? "?", limit: q.limit ?? "?" });
      resultEl.setText(t("connOk", { usage }) + (s.account ? "" : t("connOkNoAccount")));
    } catch (err) {
      resultEl.setText(t("connFail", { msg: (err as Error).message }));
    }
  }
}

type PublySettingDefinition = Omit<SettingDefinitionRender, "render"> & {
  render: (row: Setting) => void | (() => void);
  renderIntro?: (container: HTMLElement) => void;
};
