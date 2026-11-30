# DubAI — Proje İnceleme ve Teknik Notlar

Bu doküman, **DubAI** projesinin mevcut mimarisini, tamamlanan ve eksik kalan bileşenlerini, tespit edilen teknik sorunları ve sonraki geliştirme adımlarını özetler.

---

## 1. Genel Bakış ve Teknoloji Yığını

**DubAI**, web üzerinden video/medya içeriği alıp yapay zekâ destekli transkripsiyon, altyazı düzenleme ve dublaj süreçlerini yönetmeyi hedefleyen bir **Angular + Electron** masaüstü uygulamasıdır.

| Katman | Teknoloji / Paket |
| :--- | :--- |
| **Frontend** | Angular `^22.3.0` (standalone bileşenler), RxJS `~7.8.0` |
| **Stil & Animasyon** | Tailwind CSS `^4.3.5`, GSAP `^3.15.1`, `@ng-icons/material-icons` |
| **Masaüstü / Backend** | Electron `^45.5.0`, `esbuild` (CJS bundle), `electron-store` `^12.0.0` |
| **Harici CLI Araçları** | `ffmpeg` (kurulum kontrolü), `yt-dlp` (içerik metadata çekimi) |
| **Geliştirme Komutu** | `npm start` (`ng serve` + `esbuild` + `electron .`) |

---

## 2. Mimari ve Dizin Yapısı

### Electron Katmanı (`electron/`)
* `electron/main.ts` — `800×600` pencere oluşturur, `SetupService` ve `WebInstallationService` örneklerini başlatır, `will-download` olayını dinler.
* `electron/preload.ts` — `window.API` üzerinden 4 IPC metodunu renderer katmanına açar:
  * `SelectDirectory()`
  * `SetGPTToken(token)`
  * `SetupChecker()`
  * `GetContent(url)`
* `electron/services/config.service.ts` — `electron-store` üzerinden `videosDirectory` ve `gptToken` ayarlarını saklar.
* `electron/services/setup.service.ts` — Video klasörü seçimi, GPT token kaydı ve `ffmpeg -version` kurulum kontrolünü (`SetupStatus`) yönetir.
* `electron/services/webInstallation.service.ts` — `yt-dlp -J` komutuyla içerik bilgilerini (`Content` DTO) JSON olarak alır ve Electron indirme olaylarını dinler.
* `electron/services/gpt.service.ts` — OpenAI `/v1/audio/transcriptions` endpoint'ine istek atan taslak transkripsiyon servisi.
* `electron/DTOs/content.ts` — `yt-dlp` JSON çıktısına karşılık gelen `Content`, `ContentFormat` ve `ContentDownloadOptions` tip tanımları.

### Angular Katmanı (`src/app/`)
* **Başlangıç Yönlendirmesi (`app.component.ts`, `app.routes.ts`):** Açılışta `window.API.SetupChecker()` sonucuna göre `/home` (`status === 0`) veya `/welcome` rotasına yönlendirir.
* **Welcome (`features/welcome/`):** GSAP `slidingComponents` ile adım adım kurulum sihirbazı (`welcome`, `folderSelection`, `gptToken`, `ffmpegInstallation`, `installationComplete`, `noInternet`, `loading`).
* **Home (`features/home/`):**
  * `content-picker`: URL girişi ve `GetContent` çağrısı.
  * `content-viewer`: Çekilen içeriğin önizlemesi.
  * Tam ekran menü üzerinden `Settings` ve `Subtitle Editor` sayfalarına geçiş.
* **Settings (`features/settings/`):** Yer tutucu (placeholder) sayfası.
* **Subtitle Editor (`features/subtitle-editor/`):** Yer tutucu (placeholder) sayfası.
* **Tasarım Rehberi (`DESIGN_PREFERENCES.md`):** *Chromatic Minimalism & Studio Focus* tasarım dilini, renk/tipografi sistemini ve animasyon kurallarını tanımlar.

---

## 3. Mevcut Durum Özeti

### Çalışan / Temeli Atılmış Kısımlar
- [x] Electron + Angular geliştirme ve build hattı (`esbuild` + `ng build`)
- [x] `electron-store` tabanlı kalıcı yapılandırma servisi (`ConfigService`)
- [x] Kurulum sihirbazı akışı (klasör seçimi, GPT token, FFmpeg kontrolü, internet durumu)
- [x] `yt-dlp -J` ile video metadata çekme ve TypeScript DTO modellemesi
- [x] GSAP tabanlı sahne geçişleri ve sayfa yönlendirmeleri (`/welcome`, `/home`, `/settings`, `/subtitle-editor`)

### Eksik / Taslak Aşamasındaki Kısımlar
- [ ] `ContentViewerComponent` yalnızca başlık (`contentInfo?.title`) gösteriyor; format/kalite seçimi, indirme ve dublaj başlatma henüz yok.
- [ ] `GptService` henüz `main.ts` / `preload.ts` IPC köprüsüne bağlı değil.
- [ ] `SettingsPageComponent` ve `SubtitleEditorPageComponent` yalnızca placeholder içerik barındırıyor.
- [ ] `WebInstallationService.downloadUrl()` metodu IPC üzerinden erişilebilir değil.
- [ ] `uvr-installation` bileşeni mevcut ancak kurulum akışına dahil edilmemiş.
- [ ] `DESIGN_PREFERENCES.md` içindeki modern tasarım sistemi henüz bileşenlere tam olarak uygulanmamış.

---

## 4. Dikkat Çeken Teknik Noktalar ve Riskler

1. **Komut Enjeksiyonu Riski (`electron/services/webInstallation.service.ts:65`)**
   * `execPromise(\`yt-dlp -J "${url}"\`)` kullanımı, `url` doğrudan shell komutuna eklendiği için güvenlik riski taşır.
   * **Öneri:** `execFile` (promisify edilmiş) kullanarak argümanları dizi olarak geçmek (`execFilePromise('yt-dlp', ['-J', url])`) ve URL formatını doğrulamak.

2. **Eksik Hata Yönetimi (`src/app/features/home/components/content-picker/content-picker.component.ts:30-34`)**
   * `window.API.GetContent(this.url).then(...)` çağrısında `.catch()` veya `.finally()` bloğu bulunmuyor.
   * **Etki:** Geçersiz URL, ağ hatası veya `yt-dlp` hatasında `isContentInfoLoading` sonsuza kadar `true` kalır.
   * **Öneri:** `try/catch/finally` ekleyerek hata mesajı göstermek ve loading durumunu sıfırlamak.

3. **View State Güncelleme Eksikliği (`src/app/features/home/home-page/home-page.component.ts:35-39`)**
   * `onContentPicked` içinde `slidingComponents(this.currentView, 'contentViewer')` çağrılıyor ancak dönüş değeri `this.currentView`'a atanmıyor.
   * **Öneri:** `this.currentView = slidingComponents(this.currentView, 'contentViewer');` şeklinde güncellemek.

4. **OpenAI Transkripsiyon İsteğinde Eksik Parametre (`electron/services/gpt.service.ts:10-13`)**
   * `/v1/audio/transcriptions` endpoint'ine gönderilen `FormData` içinde zorunlu `model` alanı (ör. `whisper-1` veya `gpt-4o-transcribe`) eklenmemiş.
   * Ayrıca `apiKey` constructor aşamasında bir kez okunuyor; kullanıcı sonradan token güncellerse eski değerde kalabilir. İstek anında `ConfigService.getGptToken()` üzerinden okumak daha sağlıklı olur.

5. **Tarayıcı Ortamında `window.API` Kontrolü (`src/app/app.component.ts:16`)**
   * Uygulama Electron dışında doğrudan tarayıcıda (`http://localhost:4200`) açıldığında `window.API` tanımsız olacağı için hata verir.
   * **Öneri:** Opsiyonel kontrol veya geliştirme amaçlı mock fallback eklemek.

---

## 5. Önerilen Sonraki Adımlar

1. **Hızlı Düzeltmeler:** `yt-dlp` için `execFile` geçişi, `ContentPicker` hata yakalama ve `HomePage` `currentView` ataması.
2. **İçerik Görüntüleme ve İndirme:** `ContentViewer` ekranına thumbnail, süre, format/ses seçimi ve indirme ilerleme çubuğu eklenmesi.
3. **Ayarlar Sayfası:** `SettingsPage` içinde `videosDirectory` ve `gptToken` değerlerini görüntüleme/güncelleme IPC bağlantıları.
4. **Transkripsiyon & Altyazı Akışı:** `GptService` düzeltilip IPC'ye bağlanması ve `SubtitleEditor` ekranının temel altyazı listesi/zaman kodu düzenleyicisi ile hayata geçirilmesi.
5. **Tasarım Uyumu:** `DESIGN_PREFERENCES.md` rehberindeki atmosferik renkler, cam dokulu girdiler ve tipografi sisteminin sayfalara uygulanması.
