# DubAI — Design Preferences & Artistic Direction

> **Tasarım Manifestosu:** *Chromatic Minimalism & Studio Focus*
> DubAI, karmaşık menüler ve gürültülü paneller yerine **duygusal renk atmosferi**, **tek odaklı sinematik akış** ve **sessiz stüdyo hassasiyeti** üzerine kurulu modern bir masaüstü ses/dublaj deneyimi sunar.

---

## 1. Sanatsal Vizyon ve Temel Felsefe

Projenin mevcut yapısındaki en güçlü sanatsal karakter, arayüzü klasik bir "araç kutusu" gibi değil, **duruma göre nefes alan tek sahneli bir kreatif cihaz (creative appliance)** gibi kurgulamasıdır:

1. **Renk = Durum (Color-as-State):** Arka plan rengi sadece dekorasyon değil, uygulamanın o anki ruh halidir. Kullanıcı ekrana baktığı milisaniyede sistemin hazır mı, başarıya mı ulaştığını yoksa bağlantı hatası mı verdiğini hisseder.
2. **Tek Sahne, Sıfır Gürültü (Single-Stage Focus):** `800×600` kompakt Electron penceresi içinde her adımda yalnızca tek bir amaç vardır. Dikkat dağıtan yan çubuklar, üst araç çubukları veya gereksiz kart yığınları yoktur.
3. **Koreografili Akış (Choreographed Motion):** Görünümler aniden değişmez; GSAP destekli yatay kayma (`slidingComponents`), dönüşen hamburger-çarpı menüsü ve tam ekran tipografik navigasyon ile akıcı bir hikâye anlatımı kurulur.
4. **İki Modlu Estetik Köprü:**
   - **Akış Modu (Welcome & Home):** Tam ekran renkli atmosferik tuval üzerinde davetkâr, hızlı ve yalın etkileşim.
   - **Stüdyo Modu (Subtitle Editor & Settings):** Göz yormayan derin koyu (Obsidian/Slate) zemin üzerinde hassas düzenleme ve teknik kontrol.

---

## 2. Modern Renk Sistemi (Atmospheric Chromatics)

Mevcut düz renkler (`bg-blue-400`, `bg-green-400`, `bg-red-400`, `bg-slate-900`) korunarak **derinlikli, kadifemsi ve modern** bir seviyeye taşınır. Düz tek renk yerine yumuşak radyal ışık kaynağı içeren atmosferik geçişler tercih edilir.

### Durum Bazlı Atmosferik Tuvaller (Flow Mode)

| Durum | Anlam | Modern Arka Plan Yaklaşımı | Vurgu / Metin Kontrastı |
| :--- | :--- | :--- | :--- |
| **Primary / Active** *(Welcome, Setup, Home)* | Odak, yaratıcılık, akış | **Electric Azure → Deep Cobalt** (`#3B82F6` → `#1D4ED8` + üst merkezde yumuşak `#60A5FA` ışıması) | Saf beyaz (`#FFFFFF`) metin, yumuşak buz mavisi (`#DBEAFE`) ikincil metin |
| **Success** *(Installation Complete, Export Done)* | Tamamlanma, ferahlık | **Vibrant Emerald → Deep Teal** (`#10B981` → `#047857`) | Saf beyaz metin, nane tonlu (`#D1FAE5`) alt metin |
| **Error / Offline** *(No Internet, Failed)* | Uyarı, kesinti | **Coral Rose → Deep Crimson** (`#F43F5E` → `#BE123C`) | Saf beyaz metin, açık gül (`#FFE4E6`) alt metin |
| **Processing / AI** *(Transcribing, Dubbing)* | Yapay zekâ üretimi | **Azure + Subtle Violet Aura** (yavaş nefes alan radyal ışık animasyonu) | Beyaz metin + geometrik hareketli yükleyici |

### Stüdyo ve Navigasyon Modu (Dark Studio Mode)

| Yüzey | Token / Değer | Kullanım |
| :--- | :--- | :--- |
| **Canvas (Ana Zemin)** | `#0B0F19` (Deep Obsidian) | Subtitle Editor, Settings ana arka planı |
| **Elevated Surface** | `#111827` / `rgba(255, 255, 255, 0.04)` | Kartlar, ayar grupları, zaman çizelgesi blokları |
| **Overlay / Fullscreen Menu** | `rgba(7, 10, 18, 0.88)` + `backdrop-filter: blur(20px)` | Tam ekran navigasyon katmanı |
| **Hairline Border** | `rgba(255, 255, 255, 0.08)` | İnce, zarif katman ayrımları |
| **Studio Accent** | `#38BDF8` (Sky Glow) | Aktif zaman kodu, seçili altyazı satırı, odak halkası |

> **Önemli Kural:** Akış Modu'ndan Stüdyo Modu'na geçerken sert bir sıçrama olmamalıdır; tam ekran koyu buzlu cam menü (`backdrop-blur-xl`) bu iki dünya arasında görsel bir köprü (transition bridge) görevi görür.

---

## 3. Tipografi ve Hiyerarşi

Varsayılan sistem fontları yerine ses, medya ve modern masaüstü araçlarına yakışan net bir tipografi eşleşmesi kullanılır:

- **Display / Başlıklar:** `Plus Jakarta Sans` veya `Space Grotesk` — güçlü geometrik karakter, sıkı harf aralığı (`tracking-tight`).
- **Arayüz / Gövde:** `Inter` — küçük boyutlarda yüksek okunabilirlik, temiz formlar.
- **Teknik / Zaman Kodları:** `JetBrains Mono` — SRT zaman damgaları (`00:01:24,500`), dosya yolları, API anahtarları ve FFmpeg çıktıları için (`tabular-nums` zorunlu).

### Tipografi Ölçeği
- **Hero Başlık (`DubAI`):** `text-5xl` (`48px`), `font-bold`, `tracking-tight`
- **Sahne Başlığı (`Transcribe the content`):** `text-3xl` (`30px`), `font-semibold`, `tracking-tight`
- **Tam Ekran Menü Öğeleri:** `text-4xl` (`36px`), `font-light`, `tracking-wide`
- **Açıklama Metinleri:** `text-sm` veya `text-base` (`14px–16px`), `%80` opaklık (`text-white/80`), maksimum satır genişliği `max-w-sm` / `max-w-md`
- **Alt Bilgi / Linkler:** `text-xs` (`12px`), `text-white/60`, hover'da `text-white`

---

## 4. Yüzeyler, Bileşenler ve Dokunsallık

DubAI'nin imza görsel dili **Yarı Saydam Cam (Tinted Glass)** + **Ters Kontrastlı Beyaz CTA (Inverted Tactile Button)** ikilisine dayanır.

### 4.1. Birincil Aksiyon Butonu (Signature Inverted CTA)
- Arka plan: Saf beyaz (`bg-white`)
- Metin rengi: İçinde bulunduğu tuvalin derin tonu (`text-blue-600`, `text-emerald-600`, `text-rose-600`)
- Köşe yuvarlaklığı: `rounded-xl` (`12px`) veya tam pill (`rounded-full`)
- Gölge ve Mikro Etkileşim: Hafif yükselti gölgesi (`shadow-lg shadow-black/15`), hover'da hafif parlama + `translateY(-1px)`, tıklamada `active:scale-[0.98]`.

### 4.2. Girdi Alanları (Frosted Glass Inputs)
Düz `border-gray-300` yerine renkli tuvalle bütünleşen buzlu cam giriş alanları:
- Arka plan: `bg-white/12` (`backdrop-blur-md`)
- Kenarlık: `border border-white/25`, focus durumunda `border-white/70 ring-4 ring-white/15`
- Placeholder: `placeholder:text-white/60`
- Birleşik Medya Seçici (URL + Klasör İkonu): İkon alanı bağımsız bir hover hedefine (`hover:bg-white/15 rounded-lg`) sahip olmalı; sürükle-bırak (drag & drop) sırasında kesikli parlak çerçeve ile tepki vermelidir.

### 4.3. İkonografi ve Özel Yükleyici
- **İkon Seti:** Material Icons (temiz ve tutarlı çizgi ağırlığı) + özel marka SVG'leri (`gpt-icon`, `ffmpeg-icon`).
- **Yükleyici (Loading):** Mevcut 3 kareli yörünge SVG animasyonu (`loading.component.html`) projenin minimalist karakterine çok yakışır; `currentColor` ile bulunduğu buton veya tuval rengine otomatik uyum sağlamaya devam etmelidir.

---

## 5. Hareket ve Animasyon Dili (GSAP + CSS)

Animasyonlar süs değil, **mekânsal yönelim** sağlar. Tüm geçişler hızlı, yumuşak ve ağırlık hissine sahip olmalıdır.

- **Sahne Geçişleri (`slidingComponents`):**
  - Mevcut `x: ±200, duration: 0.3, power2.inOut` yaklaşımı korunur; daha modern bir akış için mesafe `±64px` aralığına çekilip hafif `scale(0.98 → 1)` ve `power3.out` ivmelenmesi ile rafine edilir.
- **Arka Plan Renk Geçişi:** Durum değiştiğinde tuval rengi `500ms–700ms ease-out` ile yumuşakça eriyerek (cross-fade) değişir.
- **Tam Ekran Menü:**
  - Hamburger → `X` SVG dönüşümü korunur (`duration-300`).
  - Menü açıldığında katman hafif `opacity + backdrop-blur` ile gelir, menü maddeleri `60ms` gecikmeli (staggered) olarak aşağıdan yukarı (`y: 16 → 0`) süzülür.
  - Hover'da soldan sağa uzanan alt çizgi (`scale-x-0 → scale-x-100`) DubAI'nin imza etkileşimi olarak kalır.
- **Erişilebilirlik:** `prefers-reduced-motion: reduce` aktifse kayma ve büyüme hareketleri yalnızca yumuşak `opacity` geçişine düşürülür.

---

## 6. Yerleşim ve Masaüstü (Electron) Deneyimi

- **Pencere Oranı:** Varsayılan `800×600` kompakt başlangıç boyutu; Stüdyo Modu (Subtitle Editor) için esnek genişleyebilir yapı (`min-width: 800px`, `min-height: 600px`).
- **Hava ve Boşluk (Breathing Room):** Elemanlar ekran kenarlarına yapışmaz; üst/alt kenarlarda en az `24px–32px` güvenli boşluk bırakılır.
- **Merkez Odak:** Akış Modu'nda tüm içerik dikey ve yatay olarak merkezlenir; üstte yalnızca minimal menü tetikleyici, altta ise düşük kontrastlı proje bağlantısı yer alır.
- **Stüdyo Ekranları (Subtitle Editor & Settings):**
  - Üstte temiz geri dönüş başlığı (`← Subtitle Editor` / `← Settings`).
  - İçerik maksimum okuma genişliğiyle sınırlı veya iki sütunlu (ör. sol: video/ses önizleme, sağ: zaman kodlu altyazı listesi) dengeli ızgara düzeni.

---

## 7. Tasarım İlkeleri Özeti (Do / Don't)

| Yap (Do) | Yapma (Don't) |
| :--- | :--- |
| Durumu tam ekran renk atmosferiyle hissettir. | Her adımı ağır beyaz kartların veya kalın gölgeli kutuların içine hapsetme. |
| Cam dokusu (`bg-white/10`, `backdrop-blur`) ile arka planı nefes alır bırak. | Renkli zemin üzerinde mat gri (`border-gray-300`, `bg-gray-200`) sınırlar kullanma. |
| Tek ekranda tek ana eylem (CTA) öne çıkar. | Aynı sahnede birbiriyle yarışan birden fazla parlak buton koyma. |
| GSAP ile akıcı, yönlü ve tutarlı sahne geçişleri kur. | Sayfaları sert `display: block/none` sıçramalarıyla değiştirme. |
| Stüdyo sayfalarında `JetBrains Mono` + koyu obsidyen zeminle netlik sağla. | Akış Modu'nun parlak mavisini uzun süre metin/altyazı düzenlenen ekranlara taşıma. |

---

## 8. Önerilen Tailwind / CSS Token Başlangıcı

`src/styles.css` içinde tanımlanabilecek temel tasarım değişkenleri:

```css
:root {
  /* Atmospheric Flow Gradients */
  --dub-bg-primary: radial-gradient(circle at 50% 0%, #60a5fa 0%, #3b82f6 42%, #1d4ed8 100%);
  --dub-bg-success: radial-gradient(circle at 50% 0%, #34d399 0%, #10b981 45%, #047857 100%);
  --dub-bg-error:   radial-gradient(circle at 50% 0%, #fb7185 0%, #f43f5e 45%, #be123c 100%);

  /* Dark Studio Surfaces */
  --dub-studio-bg: #0b0f19;
  --dub-studio-surface: rgba(255, 255, 255, 0.04);
  --dub-studio-border: rgba(255, 255, 255, 0.08);
  --dub-studio-accent: #38bdf8;

  /* Glass & Motion */
  --dub-glass-bg: rgba(255, 255, 255, 0.12);
  --dub-glass-border: rgba(255, 255, 255, 0.24);
  --dub-ease-smooth: cubic-bezier(0.22, 1, 0.36, 1);
}
```
