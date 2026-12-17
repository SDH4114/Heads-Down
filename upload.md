# Публикация в Chrome Web Store и Microsoft Edge Add-ons

Оба магазина принимают один и тот же архив: `dist/heads-down-chromium-<версия>.zip`.

## 0. Подготовка (один раз на каждую версию)

1. Проверь расширение руками в настоящем Chrome или Edge:
   ```sh
   node scripts/build-chromium.mjs
   ```
   Открой `chrome://extensions` (или `edge://extensions`), включи **Developer mode**, нажми **Load unpacked** и выбери `dist/chromium`. Пройдись по основным сценариям: блокировка, Pomodoro, таймер, пароль.
2. Прогони тесты:
   ```sh
   node --test
   ```
3. Собери архив:
   ```sh
   node scripts/build-chromium.mjs --zip
   ```
   Получится `dist/heads-down-chromium-0.5.1.zip`. Он содержит `manifest.json` в корне, как требуют оба магазина.
4. Подготовь картинки (в репозитории их нет):
   - **Скриншоты** — 1280x800 px. Для Chrome нужен минимум 1, максимум 5. Для Edge они необязательны (до 6 штук, 640x480 или 1280x800). Подойдут popup, страница настроек и страница блокировки, снятые на фоне браузера.
   - **Иконка** — `icons/icon-128.png`. Chrome требует 128x128. Edge просит квадрат: рекомендует 300x300, минимум 128x128.
   - **Promo tile** 440x280 и 1400x560 — по желанию в обоих магазинах.
5. **Privacy policy URL.** Расширение ничего не отправляет наружу, но оба магазина просят ссылку на политику. Проще всего положить в репозиторий `PRIVACY.md` (текст ниже) и дать ссылку на него на GitHub: `https://github.com/SDH4114/Heads-Down/blob/main/PRIVACY.md`.

Каждая новая версия магазина — это новый `version` в `manifest.json`. Тот же номер повторно загрузить нельзя.

---

## 1. Chrome Web Store

### Аккаунт
1. Зайди в Developer Dashboard: <https://chrome.google.com/webstore/devconsole> под своим Google-аккаунтом.
2. Прими developer agreement и оплати **разовый регистрационный взнос**. Его сумму документация Google не называет; в Chromium Blog (2020) и в прессе фигурирует $5.
3. Email разработчика после создания аккаунта **поменять нельзя**, выбирай сразу правильный.
4. Включи уведомления на странице **Account**, чтобы получать письма о результатах ревью.

### Загрузка
1. **Add new item** → **Choose file** → выбери zip → **Upload**.
2. Заполни вкладки:

**Store Listing**
- Description — подробное описание (черновик ниже).
- Category — например, *Productivity* (Workflow & Planning).
- Language — English. Название и короткое описание подтянутся из `_locales`.
- Store icon — `icons/icon-128.png`.
- Screenshots — хотя бы один, 1280x800.

**Privacy**
- Single purpose — текст ниже.
- Permission justification — по полю на каждое разрешение, тексты ниже.
- Remote code — **No, I am not using remote code**.
- Data usage — ничего не отмечать в списке собираемых данных, поставить все галочки-сертификации.
- Privacy policy URL — ссылка на `PRIVACY.md`.

**Distribution**
- Free, все регионы, Public. Или Unlisted, если сначала хочешь проверить установку по ссылке.

**Test instructions** — по желанию, текст «Заметки для ревьюеров» ниже.

3. **Submit for Review**. Если хочешь сам выбрать момент публикации, сними галочку автопубликации. После одобрения у тебя 30 дней, чтобы опубликовать, иначе заявка вернётся в черновик.
4. Срок ревью Google не обещает. Широкие разрешения (`<all_urls>`, `tabs`) обычно удлиняют проверку.

Ограничение: новому издателю разрешено максимум 2 опубликованных расширения.

---

## 2. Microsoft Edge Add-ons

### Аккаунт (бесплатно)
1. Нужен Microsoft account (Outlook/Hotmail/Live) или вход через GitHub. Рабочий или учебный аккаунт **не подходит**.
2. Зайди в Partner Center: <https://partner.microsoft.com/dashboard/microsoftedge/public/login>.
3. Заполни форму регистрации:
   - Account country/region — потом не меняется.
   - Account type — **Individual**: проверка быстрее, потом тоже не меняется.
   - Publisher display name — до 50 символов.
   - Контакты.
   - Прими App Developer Agreement → **Finish**.
4. Дождись письма о верификации. Статус виден в **Open Account Settings**.

### Загрузка
1. **Create new extension** → перетащи zip.
2. **Availability**:
   - Visibility — **Public** или **Hidden** (тогда установка только по ссылке).
   - Markets — все.
3. **Properties**:
   - Category — например, *Productivity*.
   - Website и Support — по желанию, можно GitHub-репозиторий.
   - Mature content — не отмечать.
4. **Privacy** (поля как в Chrome, тексты ниже):
   - Single purpose.
   - Permission justification.
   - Remote code — **No**.
   - Data usage — ничего не собирается, поставить сертификации.
   - Privacy policy URL.
5. **Store listings**. В пакете два языка (`en`, `ru`), поэтому Edge попросит заполнить **каждый**:
   - Description — **минимум 250 символов**, максимум 10 000. Черновики EN и RU ниже, оба длиннее 250.
   - Extension logo — `icons/icon-128.png`. Кнопкой **Duplicate** можно скопировать его во второй язык.
   - Название и short description берутся из манифеста и здесь не редактируются.
   - Search terms — до 7 штук, например: focus, site blocker, pomodoro, productivity, study.
6. **Publish** → в поле **Notes for certification** вставь заметки для ревьюеров → **Publish**.
7. Сертификация занимает до 7 рабочих дней. После неё статус меняется на **In the Store**.

---

## 3. Тексты для форм

### Single purpose
> Heads Down blocks distracting websites so the user can focus: a blocklist or allowlist, Pomodoro work sessions, and optional password and timer locks for its own settings.

### Permission justifications
- **storage** — Saves the user's lists, mode, schedule, Pomodoro settings, password hash, lock timer and work statistics (daily counts of blocked visits per site and focus minutes, kept 90 days) locally in the browser.
- **tabs** — Reads the URLs of open tabs to redirect tabs that are already showing a blocked site when blocking starts, and to add the current site to a list from the popup.
- **notifications** — Shows a notification when a Pomodoro phase changes (work, break, long break) and confirms the keyboard shortcuts.
- **alarms** — Wakes the service worker when a lock timer or Pomodoro phase ends and when a scheduled time range starts or ends, so blocking rules are updated on time.
- **declarativeNetRequestWithHostAccess** — Redirects main-frame navigations to blocked sites to the extension's own block page, using rules computed from the user's lists.
- **Host permission `<all_urls>`** — The user chooses which sites to block, so redirect rules and tab checks must work on any website. No page content is read or modified, and no data leaves the browser.

### Заметки для ревьюеров (Test instructions / Notes for certification)
> No account is needed. To test: open the extension's Settings, add "example.com" to the blocklist, click Save, then turn Focus on. Opening example.com shows the extension's block page. The Pomodoro section starts work/break sessions (it blocks only during work). An optional password can be set under Locks; the password is stored only as a PBKDF2 hash in local storage. The extension makes no network requests of its own and collects no data.

### Описание (EN, для Chrome и Edge)
> Heads Down blocks distracting websites so you can stay on one task.
>
> - Blocklist or allowlist: block only the sites you list, or allow only those and block everything else. A domain covers its subdomains; add a path to block only part of a site, like youtube.com/shorts.
> - Always blocked: a list that stays blocked even with focus off.
> - Schedule: block on weekdays from 9 to 5, or any time ranges you set.
> - Pomodoro: work and break sessions (25/5 by default). Sites are blocked only during work, and a notification marks each phase.
> - Work statistics: focus minutes, Pomodoros, blocked visits, your most blocked sites and your streak.
> - Protection: a password, or a pause instead (wait 2 minutes or retype 10 random words before loosening the rules). A lock timer freezes your settings until it ends.
> - A block page with your own note to yourself. Keyboard shortcuts for focus and Pomodoro. Export your settings and statistics to a file.
>
> Everything stays in your browser: no account, no tracking, no network requests. Interface in English and Russian, light and dark themes.

### Описание (RU, для Edge)
> Heads Down блокирует отвлекающие сайты, чтобы ты мог заниматься одним делом.
>
> - Чёрный или белый список: блокируются только сайты из списка или открыты только они. Домен включает поддомены; добавь путь, чтобы блокировать часть сайта, например youtube.com/shorts.
> - Всегда заблокированы: список, который работает даже с выключенным фокусом.
> - Расписание: например, по будням с 9 до 18, или любые свои интервалы.
> - Pomodoro: циклы работы и перерывов (по умолчанию 25/5). Сайты блокируются только во время работы, о смене фазы приходит уведомление.
> - Статистика работы: минуты фокуса, Pomodoro, блокировки, самые блокируемые сайты и серия дней.
> - Защита: пароль или пауза вместо него (подождать 2 минуты или перепечатать 10 случайных слов, прежде чем ослабить правила). Таймер блокировки замораживает настройки до своего конца.
> - Страница блокировки с твоей запиской себе. Горячие клавиши для фокуса и Pomodoro. Экспорт настроек и статистики в файл.
>
> Всё хранится только в браузере: без аккаунта, без слежки, без сетевых запросов. Интерфейс на русском и английском, светлая и тёмная темы.

### PRIVACY.md (положить в репозиторий)
```markdown
# Heads Down — Privacy Policy

Heads Down does not collect, transmit, sell or share any personal data.

- All settings (site lists, mode, Pomodoro settings, lock timer) are stored locally in the browser's extension storage.
- An optional password is stored only as a salted PBKDF2-SHA-256 hash, locally.
- The extension reads the address of pages being opened only to decide, inside the browser, whether to show its block page. Addresses are not stored in history or sent anywhere.
- Work statistics are kept locally for 90 days: per day, the number of visits to blocked sites with their domain names, Pomodoro sessions and focus minutes. They never leave the browser unless you export them to a file yourself, and you can reset them in the settings.
- The extension makes no network requests of its own and contains no analytics or third-party code.

Contact: https://github.com/SDH4114/Heads-Down/issues
```

---

## 4. Обновления

1. Подними `version` в `manifest.json`.
2. Собери архив: `node scripts/build-chromium.mjs --zip`.
3. Загрузи новый пакет:
   - Chrome: Dashboard → твой item → **Package** → **Upload new package** → **Submit for Review**.
   - Edge: Partner Center → extension → **Packages** → **Update** → загрузить zip → **Publish**.

## Не проверено
- Свободно ли имя «Heads Down» в Chrome Web Store и Edge Add-ons. На AMO оно занято несколько раз, поэтому магазины могут попросить другое имя.
- Живой Edge и брендированный Chrome: расширение тестировалось только в Chrome for Testing 153.

## Источники
- Chrome: [регистрация](https://developer.chrome.com/docs/webstore/register), [публикация](https://developer.chrome.com/docs/webstore/publish), [Store Listing](https://developer.chrome.com/docs/webstore/cws-dashboard-listing), [Privacy](https://developer.chrome.com/docs/webstore/cws-dashboard-privacy), [взнос $5 — Chromium Blog 2020](https://blog.chromium.org/2020/03/new-developer-dashboard-and.html?m=0)
- Edge: [регистрация](https://learn.microsoft.com/en-us/microsoft-edge/extensions/publish/create-dev-account), [публикация](https://learn.microsoft.com/en-us/microsoft-edge/extensions/publish/publish-extension), [порт с Chrome](https://learn.microsoft.com/en-us/microsoft-edge/extensions/developer-guide/port-chrome-extension)
