"use client";

import Link from "next/link";
import Image from "next/image";
import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import type Quill from "quill";
import { appConfig, blogHexColor, blogHighlightColor, blogLinkUrl, blogTextColor, type Locale } from "@/lib/config";
import { blogArticleUrl, blogEditorReturnUrl, pageUrl } from "@/lib/routing";
import "quill/dist/quill.snow.css";

type TextFields = { title: string; subtitle?: string; category?: string; html: string; seoTitle: string; seoDescription: string; heroAlt: string; thumbnailAlt: string; updatedAt?: string };
type Article = { _id: string; slug: string; version: number; heroUrl: string; thumbnailUrl: string; state?: "active" | "deleting" | "deleted"; pendingImageCleanup?: string[]; cleanupStuck?: boolean; locales: { bg: TextFields; en?: TextFields } };
type ArticleRow = Pick<Article, "_id" | "slug" | "version" | "locales" | "state" | "pendingImageCleanup" | "cleanupStuck">;
type PendingImage = { file: File; preview: string };
let localImageRegistered = false;

function RichEditor({ initial, onChange, onImage, allowImage, locale }: { initial: string; onChange: (html: string) => void; onImage: (file: File, button: HTMLElement | null) => { preview: string; alt: string } | null; allowImage: boolean; locale: Locale }) {
  const host = useRef<HTMLDivElement>(null);
  const linkId = useId();
  const linkHintId = `${linkId}-hint`;
  const linkErrorId = `${linkId}-error`;
  const editor = useRef<Quill | null>(null);
  const linkRange = useRef<{ index: number; length: number } | null>(null);
  const [linkForm, setLinkForm] = useState<{ href: string; text: string; error: string } | null>(null);
  const onChangeRef = useRef(onChange);
  const onImageRef = useRef(onImage);
  onChangeRef.current = onChange; onImageRef.current = onImage;
  useEffect(() => {
    let active = true;
    void import("quill").then(({ default: QuillClass }) => {
      if (!active || !host.current) return;
      if (!localImageRegistered) {
        const ImageFormat = QuillClass.import("formats/image") as typeof import("quill/formats/image").default;
        class LocalImage extends ImageFormat { static sanitize(url: string) { return url.startsWith("blob:") ? url : super.sanitize(url); } }
        QuillClass.register(LocalImage, true);
        localImageRegistered = true;
      }
      const element = document.createElement("div");
      host.current.append(element);
      const quill = new QuillClass(element, {
        theme: "snow", modules: {
          toolbar: [[{ header: [2, 3, 4, false] }], ["bold", "italic", "underline", "strike"], [{ color: [false, ...appConfig.blog.textColors.map((color) => color.value), ...appConfig.blog.globalTextColors.map((color) => color.value)] }, { background: [false, ...appConfig.blog.highlightColors.map((color) => color.value)] }], [{ list: "ordered" }, { list: "bullet" }], ["blockquote", "code-block", "link", ...(allowImage ? ["image"] : [])], [{ align: [] }], ["clean"]],
          uploader: { handler: () => {} },
        },
      });
      editor.current = quill;
      const rootColors = getComputedStyle(document.documentElement);
      const resolvedPalette = (choices: readonly { value: string }[]) => new Map(choices.flatMap(({ value }) => {
        const color = blogHexColor(rootColors.getPropertyValue(value.slice(4, -1)));
        return color ? [[color, value] as const] : [];
      }));
      const textByColor = resolvedPalette(appConfig.blog.globalTextColors);
      const highlightByColor = resolvedPalette(appConfig.blog.highlightColors);
      quill.clipboard.addMatcher(Node.ELEMENT_NODE, (_node, delta) => {
        for (const op of delta.ops) if (op.attributes) {
          if (typeof op.attributes.color === "string") {
            const color = blogTextColor(op.attributes.color) ?? textByColor.get(blogHexColor(op.attributes.color) ?? "");
            if (color) op.attributes.color = color; else delete op.attributes.color;
          }
          if (typeof op.attributes.background === "string") {
            const color = blogHighlightColor(op.attributes.background) ?? highlightByColor.get(blogHexColor(op.attributes.background) ?? "");
            if (color) op.attributes.background = color; else delete op.attributes.background;
          }
          if (typeof op.attributes.link === "string") {
            const href = blogLinkUrl(op.attributes.link);
            if (href) op.attributes.link = href; else delete op.attributes.link;
          }
        }
        return delta;
      });
      if (initial) quill.clipboard.dangerouslyPasteHTML(initial, "silent");
      const pasteGuard = (event: ClipboardEvent) => {
        const clipboard = event.clipboardData;
        if (!clipboard) return;
        const html = clipboard.getData("text/html");
        const plain = clipboard.getData("text/plain");
        if (/<img\b[^>]*src\s*=\s*["']?data:/i.test(html)) {
          event.preventDefault();
          if (plain) quill.insertText(quill.getSelection(true)?.index ?? quill.getLength() - 1, plain, "user");
        } else if (clipboard.files.length && !html && !plain) event.preventDefault();
      };
      quill.root.addEventListener("paste", pasteGuard, true);
      quill.on("text-change", (_change, _previous, source) => { onChangeRef.current(quill.getSemanticHTML()); if (source === "user") setLinkForm(null); });
      const toolbar = quill.getModule("toolbar") as { addHandler: (name: string, handler: () => void) => void };
      const toolbarElement = host.current.querySelector(".ql-toolbar");
      function labelPicker(name: "color" | "background", choices: readonly { value: string; bg: string; en: string }[], label: string, reset: string) {
        toolbarElement?.querySelector(`.ql-${name} .ql-picker-label`)?.setAttribute("aria-label", label);
        toolbarElement?.querySelectorAll<HTMLElement>(`.ql-${name} .ql-picker-item`).forEach((item) => {
          const choice = choices.find((entry) => entry.value === item.dataset.value);
          const title = choice ? `${name === "background" ? (locale === "bg" ? "Маркиране: " : "Highlight: ") : ""}${choice[locale]}` : reset;
          item.setAttribute("aria-label", title);
          item.setAttribute("title", title);
        });
      }
      labelPicker("color", [...appConfig.blog.textColors, ...appConfig.blog.globalTextColors], locale === "bg" ? "Цвят на текста" : "Text color", locale === "bg" ? "Стандартен цвят" : "Default color");
      labelPicker("background", appConfig.blog.highlightColors, locale === "bg" ? "Маркиране на текста" : "Text highlight", locale === "bg" ? "Без маркировка" : "No highlight");
      const linkButton = toolbarElement?.querySelector<HTMLButtonElement>(".ql-link");
      const linkLabel = locale === "bg" ? "Добави или редактирай линк" : "Add or edit link";
      linkButton?.setAttribute("aria-label", linkLabel);
      linkButton?.setAttribute("title", linkLabel);
      linkButton?.setAttribute("aria-describedby", linkHintId);
      toolbar.addHandler("link", () => {
        const selection = quill.getSelection(true);
        if (!selection) return;
        let range = { index: selection.index, length: selection.length };
        let href = quill.getFormat(range.index, Math.max(range.length, 1)).link;
        if (!range.length) {
          if (typeof href !== "string" && range.index > 0) href = quill.getFormat(range.index - 1, 1).link;
          if (typeof href === "string") {
            const runs: { start: number; end: number; href: string | undefined }[] = [];
            let offset = 0;
            for (const op of quill.getContents().ops) {
              const length = typeof op.insert === "string" ? op.insert.length : 1;
              const link = typeof op.attributes?.link === "string" ? op.attributes.link : undefined;
              const last = runs.at(-1);
              if (last && last.href === link && last.end === offset) last.end += length;
              else runs.push({ start: offset, end: offset + length, href: link });
              offset += length;
            }
            const run = runs.find((item) => item.href === href && range.index >= item.start && range.index <= item.end);
            if (run) range = { index: run.start, length: run.end - run.start };
          }
        }
        linkRange.current = range;
        setLinkForm({ href: typeof href === "string" ? href : "", text: quill.getText(range.index, range.length), error: "" });
      });
      toolbar.addHandler("image", () => {
        if (!allowImage) return;
        const picker = document.createElement("input");
        picker.type = "file"; picker.accept = "image/jpeg,image/png,image/webp";
        const range = quill.getSelection(true);
        picker.onchange = () => {
          const file = picker.files?.[0];
          if (!file || !active) return;
          const selected = onImageRef.current(file, host.current?.querySelector(".ql-image") ?? null);
          if (!selected) return;
          const { preview, alt } = selected;
          quill.insertEmbed(range?.index ?? quill.getLength() - 1, "image", preview, "user");
          const image = [...quill.root.querySelectorAll("img")].find((node) => node.src === preview);
          if (image) image.alt = alt;
          onChangeRef.current(quill.getSemanticHTML());
        };
        picker.click();
      });
      onChangeRef.current(quill.getSemanticHTML());
    });
    return () => { active = false; editor.current = null; host.current?.replaceChildren(); };
  }, []);
  function applyLink() {
    const quill = editor.current;
    const range = linkRange.current;
    if (!quill || !range || !linkForm) return;
    const href = blogLinkUrl(linkForm.href);
    if (!href) { setLinkForm({ ...linkForm, error: locale === "bg" ? "Въведете вътрешен адрес като /contacts или пълен http://, https:// или mailto: адрес. За www добавете https://." : "Enter an internal path like /contacts or a full http://, https:// or mailto: address. Add https:// before www addresses." }); return; }
    if (!range.length && !linkForm.text.trim()) { setLinkForm({ ...linkForm, error: locale === "bg" ? "Въведете текст за линка." : "Enter link text." }); return; }
    if (range.length) quill.formatText(range.index, range.length, "link", href, "user");
    else quill.insertText(range.index, linkForm.text.trim(), { link: href }, "user");
    setLinkForm(null);
    quill.focus({ preventScroll: true });
  }
  const onLinkEnter = (event: React.KeyboardEvent<HTMLInputElement>) => { if (event.key === "Enter") { event.preventDefault(); event.stopPropagation(); applyLink(); } };
  return <div className="blog-rich-editor"><div ref={host} role="group" aria-label={locale === "bg" ? "Съдържание на статията" : "Article content"} />
    <p className="blog-rich-editor__color-hint">{locale === "bg" ? "Ярките цветове може да са трудно четими върху светъл фон. При маркиране текстът става тъмен; за четим оранжев текст изберете „Тъмнооранжево“." : "Bright colors can be hard to read on a light background. Highlighted text appears dark; choose Deep orange for readable orange text."}</p>
    <p id={linkHintId} className="blog-rich-editor__color-hint">{locale === "bg" ? "За линк маркирайте текст или поставете курсора, натиснете бутона за линк и въведете адрес, например /contacts. Не пишете HTML тагове." : "To add a link, select text or place the cursor, press the link button and enter an address such as /contacts. Do not type HTML tags."}</p>
    {linkForm && <div className="blog-rich-editor__link" role="group" aria-label={locale === "bg" ? "Вмъкване на линк" : "Insert link"}>
      {!linkRange.current?.length && <label>{locale === "bg" ? "Текст на линка" : "Link text"}<input value={linkForm.text} onKeyDown={onLinkEnter} onChange={(event) => setLinkForm({ ...linkForm, text: event.target.value, error: "" })} /></label>}
      <label>{locale === "bg" ? "Адрес на линка" : "Link address"}<input type="text" value={linkForm.href} onKeyDown={onLinkEnter} onChange={(event) => setLinkForm({ ...linkForm, href: event.target.value, error: "" })} aria-invalid={Boolean(linkForm.error)} aria-describedby={linkForm.error ? `${linkHintId} ${linkErrorId}` : linkHintId} autoFocus /></label>
      {linkForm.error && <p id={linkErrorId} role="alert">{linkForm.error}</p>}
      <div><button type="button" className="button button--orange" onClick={applyLink}>{locale === "bg" ? "Добави линк" : "Apply link"}</button>
        {linkRange.current?.length ? <button type="button" className="button button--outline" onClick={() => { const range = linkRange.current; if (range) editor.current?.formatText(range.index, range.length, "link", false, "user"); setLinkForm(null); editor.current?.focus({ preventScroll: true }); }}>{locale === "bg" ? "Премахни линка" : "Remove link"}</button> : null}
        <button type="button" className="button button--outline" onClick={() => { setLinkForm(null); editor.current?.focus({ preventScroll: true }); }}>{locale === "bg" ? "Отказ" : "Cancel"}</button></div>
    </div>}
  </div>;
}

const blank: TextFields = { title: "", subtitle: "", category: "", html: "", seoTitle: "", seoDescription: "", heroAlt: "", thumbnailAlt: "" };
export default function BlogAdminScreen({ locale, base, csrf, editId, invalidEdit = false }: { locale: Locale; base: string; csrf: string; editId?: string; invalidEdit?: boolean }) {
  const bg = locale === "bg";
  const [rows, setRows] = useState<ArticleRow[]>([]);
  const [article, setArticle] = useState<Article | null>(null);
  const [language, setLanguage] = useState<Locale>("bg");
  const [form, setForm] = useState<TextFields>(blank);
  const [editorKey, setEditorKey] = useState(0);
  const [pending, setPending] = useState<PendingImage[]>([]);
  const pendingRef = useRef<PendingImage[]>([]);
  pendingRef.current = pending;
  const [hero, setHero] = useState<File | null>(null);
  const [thumbnail, setThumbnail] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState(false);
  const [targetBlocked, setTargetBlocked] = useState(Boolean(editId || invalidEdit));
  const createKey = useRef(crypto.randomUUID());
  const csrfRef = useRef(csrf);
  useEffect(() => () => { for (const item of pendingRef.current) URL.revokeObjectURL(item.preview); }, []);
  const list = useCallback(async () => {
    const response = await fetch(`${appConfig.paths.blogApi}/admin`, { credentials: "same-origin", cache: "no-store" });
    if (!response.ok) throw new Error("List failed");
    setRows((await response.json()).articles);
  }, []);
  useEffect(() => { void list().catch(() => { setError(true); setNotice(bg ? "Статиите не се заредиха." : "Articles could not load."); }); }, [list, bg]);
  function field(name: keyof TextFields, value: string) { setForm((current) => ({ ...current, [name]: value })); }
  function start(articleValue: Article | null, selected: Locale = "bg") {
    for (const item of pending) URL.revokeObjectURL(item.preview);
    setArticle(articleValue); setLanguage(selected); setPending([]); setHero(null); setThumbnail(null); setNotice("");
    setForm(articleValue ? { ...blank, ...(articleValue.locales[selected] ?? { ...articleValue.locales.bg, title: "", subtitle: "", category: "", seoTitle: "", seoDescription: "" }) } : { ...blank });
    setEditorKey((key) => key + 1);
    setTargetBlocked(false);
    if (!articleValue) createKey.current = crypto.randomUUID();
  }
  async function open(id: string, selected: Locale = "bg", strict = false) {
    setBusy(true);
    try {
      const response = await fetch(`${appConfig.paths.blogApi}/admin/${id}`, { credentials: "same-origin", cache: "no-store" });
      if (!response.ok) throw new Error("Load failed");
      const loaded = (await response.json()).article as Article;
      if (strict && selected === "en" && !loaded.locales.en) throw new Error("Translation not found");
      start(loaded, selected);
    } catch { if (strict) setTargetBlocked(true); setError(true); setNotice(bg ? "Статията или преводът не се зареди." : "Article or translation could not load."); }
    finally { setBusy(false); }
  }
  useEffect(() => {
    if (invalidEdit) { setError(true); setNotice(locale === "bg" ? "Невалиден адрес на статия." : "Invalid article address."); return; }
    if (editId) void open(editId, locale, true);
  }, [editId, invalidEdit, locale]);
  const noticeId = useId();
  const [noticeRevision, setNoticeRevision] = useState(0);
  const noticeTarget = useRef<HTMLElement | null>(null);
  const submitButton = useRef<HTMLButtonElement>(null);
  const saving = useRef(false);

  useEffect(() => {
    const target = noticeTarget.current;
    if (!notice || !target || busy) return;
    if (target !== submitButton.current) target.setAttribute("aria-describedby", noticeId);
    noticeTarget.current = null;
    target.focus();
    return () => { if (target.getAttribute("aria-describedby") === noticeId) target.removeAttribute("aria-describedby"); };
  }, [notice, noticeId, noticeRevision, busy]);

  function uploadError(code: string, target: HTMLElement | null = submitButton.current) {
    const { maxFileBytes, maxImages, maxTotalBytes, maxHtmlBytes, maxPixels } = appConfig.blog;
    const mb = maxFileBytes / 1024 ** 2;
    const decimal = (maxFileBytes / 1e6).toFixed(2);
    const total = maxTotalBytes / 1024 ** 2;
    const messages: Record<string, string> = {
      file_too_large: bg ? `Изберете снимка до ${mb} MiB (около ${decimal.replace(".", ",")} MB).` : `Choose an image up to ${mb} MiB (about ${decimal} MB).`,
      processed_too_large: bg ? `След обработка снимката надвишава ${mb} MiB. Намалете резолюцията ѝ.` : `The processed image exceeds ${mb} MiB. Reduce its resolution.`,
      image_too_many_pixels: bg ? `Намалете резолюцията на снимката до ${maxPixels / 1e6} мегапиксела.` : `Reduce the image resolution to ${maxPixels / 1e6} megapixels or less.`,
      invalid_image: bg ? "Изберете валидна статична снимка във формат JPEG, PNG или WebP." : "Choose a valid still JPEG, PNG or WebP image.",
      translation_files: bg ? "За превода използвайте вече записаните снимки." : "Use the saved images for the translation.",
      too_many_images: bg ? `Можете да качите до ${maxImages} снимки наведнъж, включително основната снимка и миниатюрата.` : `Upload up to ${maxImages} images at a time, including the main image and thumbnail.`,
      form_too_large: bg ? `Снимките и текстът заедно надвишават ${total} MiB. Намалете размера им и опитайте отново.` : `Images and text together exceed ${total} MiB. Reduce their size and try again.`,
      field_too_large: bg ? `Едно от текстовите полета надвишава ${maxHtmlBytes / 1024} KiB. Съкратете текста и опитайте отново.` : `A text field exceeds ${maxHtmlBytes / 1024} KiB. Shorten the text and try again.`,
      rejected: bg ? "Сървърът отказа качването. Проверете размера и броя на файловете и полетата." : "The server rejected the upload. Check the size and number of files and fields.",
      invalid: bg ? "Проверете полетата и файловете и опитайте отново." : "Check the fields and files and try again.",
      uncertain: bg ? "Не успяхме да потвърдим записа. Проверете връзката и дали статията е запазена, преди да опитате отново." : "We could not confirm the save. Check your connection and whether the article was saved before trying again.",
      conflict: bg ? "Статията е променена другаде. Копирайте промените си, преди да я отворите отново." : "Article changed elsewhere. Copy your changes before reopening it.",
      createConflict: bg ? "Последните промени не са потвърдени. Оставете черновата отворена и проверете списъка със статии в друг раздел." : "Your latest changes are unconfirmed. Keep this draft open and check the article list in another tab.",
      expired: bg ? "Сесията е изтекла. Оставете черновата отворена и влезте отново в друг раздел." : "Your session expired. Keep this draft open and sign in again in another tab.",
      failed: bg ? "Записът не успя. Проверете полетата и опитайте отново." : "Save failed. Check the fields and try again.",
    };
    noticeTarget.current = target;
    setNoticeRevision((revision) => revision + 1);
    setError(true);
    setNotice(messages[code]);
  }
  function selectImage(input: HTMLInputElement, setFile: (value: File | null) => void) {
    const file = input.files?.[0] ?? null;
    if (file && file.size > appConfig.blog.maxFileBytes) {
      input.value = "";
      setFile(null);
      return uploadError("file_too_large", input);
    }
    setFile(file);
    setNotice("");
  }
  function addImage(file: File, button: HTMLElement | null) {
    if (file.size > appConfig.blog.maxFileBytes) {
      uploadError("file_too_large", button);
      return null;
    }
    const alt = window.prompt("Alt text / Описание на изображението")?.trim();
    if (!alt) return null;
    const preview = URL.createObjectURL(file);
    setNotice("");
    setPending((items) => [...items, { file, preview }]);
    return { preview, alt: alt.slice(0, 180) };
  }
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || saving.current) return;
    saving.current = true;
    setBusy(true); setNotice("");
    let destination: string | undefined;
    try {
      const body = new FormData();
      for (const key of ["title", "subtitle", "category", "seoTitle", "seoDescription", "heroAlt", "thumbnailAlt"] as const) body.set(key, form[key] ?? "");
      let html = form.html;
      let index = 0;
      if (language === "bg") {
        for (const { preview, file } of pending) {
          const marker = `src="${preview}"`;
          if (!html.includes(marker)) continue;
          const name = `inline-${index++}`;
          html = html.replaceAll(marker, `src="pending:${name}"`);
          body.append(name, file);
        }
        if (hero) body.set("hero", hero);
        if (thumbnail) body.set("thumbnail", thumbnail);
      }
      body.set("html", html);
      body.set("locale", language);
      if (article) body.set("version", String(article.version)); else body.set("createKey", createKey.current);

      const encoder = new TextEncoder();
      let bytes = 0, count = 0;
      for (const value of body.values()) {
        if (typeof value === "string") {
          // Browser multipart serialization normalizes line breaks before encoding.
          const size = encoder.encode(value.replace(/\r\n|\r|\n/g, "\r\n")).length;
          if (size > appConfig.blog.maxHtmlBytes) return uploadError("field_too_large");
          bytes += size;
        } else {
          if (++count > appConfig.blog.maxImages) return uploadError("too_many_images");
          if (value.size > appConfig.blog.maxFileBytes) return uploadError("file_too_large");
          bytes += value.size;
        }
      }
      if (bytes > appConfig.blog.maxTotalBytes) return uploadError("form_too_large");
      const path = `${appConfig.paths.blogApi}/admin${article ? `/${article._id}` : ""}`;
      let response = await fetch(path, { method: article ? "PUT" : "POST", credentials: "same-origin", headers: { "x-csrf-token": csrfRef.current }, body });
      if (response.status === 403) {
        const refreshed = await fetch(`${appConfig.paths.authApi}/csrf`, { credentials: "same-origin", cache: "no-store" });
        if (refreshed.status === 401) return uploadError("expired");
        if (refreshed.ok) { csrfRef.current = (await refreshed.json()).csrf; response = await fetch(path, { method: article ? "PUT" : "POST", credentials: "same-origin", headers: { "x-csrf-token": csrfRef.current }, body }); }
      }
      if (!response.ok) {
        if (response.status === 408) return uploadError("uncertain");
        if (response.status === 401) return uploadError("expired");
        if (response.status === 409) return uploadError(article ? "conflict" : "createConflict");
        if (response.status === 415) return uploadError("invalid");
        if (response.status !== 400 && response.status !== 413) return uploadError("failed");
        const data = await response.json().catch(() => null);
        const code = data?.code;
        if (response.status === 400) return uploadError(["invalid_image", "translation_files"].includes(code) ? code : "invalid");
        const known = ["file_too_large", "processed_too_large", "image_too_many_pixels", "too_many_images", "form_too_large", "field_too_large"];
        return uploadError(known.includes(code) ? code : "rejected");
      }
      const saved = (await response.json()).article as Article | null;
      if (!saved?.slug) return uploadError("uncertain");
      destination = blogArticleUrl(saved.slug, language);
    } catch { uploadError("uncertain"); }
    finally { if (!destination) { saving.current = false; setBusy(false); } }
    if (destination) window.location.assign(destination);
  }
  async function remove(target: ArticleRow) {
    if (busy) return;
    const warning = article ? (bg ? " Незапазените промени в отворения редактор ще се загубят." : " Unsaved changes in the open editor will be lost.") : "";
    if (!window.confirm(bg ? `Изтриване на „${target.locales.bg.title}“? Статията ще се скрие веднага, а снимките ще се изтрият.${warning}` : `Delete “${target.locales.bg.title}”? The article will be hidden now and its images deleted.${warning}`)) return;
    setBusy(true); setNotice("");
    let navigated = false;
    try {
      const send = () => fetch(`${appConfig.paths.blogApi}/admin/${target._id}`, { method: "DELETE", credentials: "same-origin", headers: { "Content-Type": "application/json", "x-csrf-token": csrfRef.current }, body: JSON.stringify({ version: target.version }) });
      let response = await send();
      if (response.status === 403) {
        const refreshed = await fetch(`${appConfig.paths.authApi}/csrf`, { credentials: "same-origin", cache: "no-store" });
        if (refreshed.status === 401) throw new Error("401");
        if (refreshed.ok) { csrfRef.current = (await refreshed.json()).csrf; response = await send(); }
      }
      if (!response.ok) throw new Error(String(response.status));
      window.location.assign(pageUrl("blog", locale));
      navigated = true;
    } catch (cause) {
      const status = cause instanceof Error ? cause.message : "";
      const refreshed = status === "409" ? await list().then(() => true, () => false) : false;
      setError(true);
      setNotice(status === "401" ? (bg ? "Сесията е изтекла. Влезте отново." : "Your session expired. Sign in again.")
        : status === "403" ? (bg ? "Достъпът е отказан. Презаредете страницата и опитайте отново." : "Access denied. Reload the page and try again.")
        : status === "409" ? refreshed ? (bg ? "Статията е променена или изтрита. Списъкът е обновен; ако е отворена за редакция, отворете я наново от списъка." : "The article changed or was deleted. The list has been refreshed; if it is open in the editor, reopen it from the list.") : (bg ? "Статията е променена или изтрита. Презаредете страницата." : "The article changed or was deleted. Reload the page.")
        : (bg ? "Изтриването не успя." : "Delete failed."));
    } finally { if (!navigated) setBusy(false); }
  }
  async function retryCleanup(row: ArticleRow) {
    if (busy) return;
    setBusy(true);
    try {
      const send = () => fetch(`${appConfig.paths.blogApi}/admin/${row._id}/cleanup`, { method: "POST", credentials: "same-origin", headers: { "x-csrf-token": csrfRef.current } });
      let response = await send();
      if (response.status === 403) {
        const refreshed = await fetch(`${appConfig.paths.authApi}/csrf`, { credentials: "same-origin", cache: "no-store" });
        if (refreshed.ok) { csrfRef.current = (await refreshed.json()).csrf; response = await send(); }
      }
      if (!response.ok) throw new Error("Cleanup failed");
      await list(); setError(false); setNotice(response.status === 202 ? (bg ? "Почистването още продължава." : "Cleanup is still running.") : (bg ? "Старите снимки са изтрити." : "Unused images deleted."));
    } catch { setError(true); setNotice(bg ? "Повторният опит не успя." : "Retry failed."); }
    finally { setBusy(false); }
  }
  const returnUrl = blogEditorReturnUrl(article?.slug ?? null, Boolean(article?.locales.en), language, locale);
  return <div className="auth-page"><header className="auth-header"><div className="container auth-header__inner"><Link href={pageUrl("home", locale)} aria-label={bg ? "WebCreativeTeam — начало" : "WebCreativeTeam — home"}><Image src={appConfig.brandLogoPath} alt="" width={280} height={77} unoptimized /></Link><Link href={base}>{bg ? "Администрация" : "Administration"}</Link></div></header>
    <main className="container auth-main" id="main"><div className="auth-panel"><h1>{bg ? "Статии" : "Articles"}</h1>
      {notice && <p id={noticeId} className={error ? "form-message" : "form-message form-message--success"} role={error ? "alert" : "status"}>{notice}</p>}
      <button type="button" className="button button--outline" onClick={() => start(null)} disabled={busy}>{bg ? "Нова статия" : "New article"}</button>
      <ul className="auth-list">{rows.map((row) => <li key={row._id}><span>{row.locales.bg.title} {row.locales.en ? "· EN" : "· BG"}{row.pendingImageCleanup?.length ? (bg ? " · Изчаква почистване" : " · Cleanup pending") : ""}{row.cleanupStuck ? (bg ? " · Нужна е проверка" : " · Needs attention") : ""}</span><span><button type="button" aria-label={`${bg ? "Редактирай" : "Edit"} ${row.locales.bg.title}`} onClick={() => void open(row._id)} disabled={busy}>{bg ? "Редактирай" : "Edit"}</button> <button type="button" aria-label={`${bg ? "Превод на" : "Translate"} ${row.locales.bg.title}`} onClick={() => void open(row._id, "en")} disabled={busy}>{bg ? "Превод" : "Translation"}</button> <button type="button" aria-label={`${bg ? "Изтрий" : "Delete"} ${row.locales.bg.title}`} onClick={() => void remove(row)} disabled={busy}>{bg ? "Изтрий" : "Delete"}</button>{row.pendingImageCleanup?.length ? <button type="button" onClick={() => void retryCleanup(row)} disabled={busy}>{bg ? "Повтори почистването" : "Retry cleanup"}</button> : null}</span></li>)}</ul>
      {!targetBlocked && <section><h2>{article ? language === "en" ? (bg ? "Английски превод" : "English translation") : (bg ? "Редакция" : "Edit") : (bg ? "Нова статия на български" : "New article in Bulgarian")}</h2>
        {article && <p><Link href={returnUrl} target="_blank">{bg ? "Виж статията" : "View article"}</Link></p>}
        <form className="form-stack" onSubmit={(event) => void save(event)}>
          <label>{bg ? "Заглавие" : "Title"}<input value={form.title} onChange={(event) => field("title", event.target.value)} maxLength={80} required /></label>
          <label>{bg ? "Подзаглавие" : "Subtitle"}<input value={form.subtitle ?? ""} onChange={(event) => field("subtitle", event.target.value)} maxLength={240} required={!article || (language === "en" && !article.locales.en) || Boolean(article.locales[language]?.subtitle)} /></label>
          <label>{bg ? "Категория" : "Category"}<input value={form.category ?? ""} onChange={(event) => field("category", event.target.value)} maxLength={60} required={!article || (language === "en" && !article.locales.en) || Boolean(article.locales[language]?.category)} /></label>
          <label>SEO title<input value={form.seoTitle} onChange={(event) => field("seoTitle", event.target.value)} maxLength={70} required /></label>
          <label>SEO description<textarea value={form.seoDescription} onChange={(event) => field("seoDescription", event.target.value)} maxLength={160} required /></label>
          <label>{bg ? "Alt за основното изображение" : "Main image alt"}<input value={form.heroAlt} onChange={(event) => field("heroAlt", event.target.value)} maxLength={180} required /></label>
          <label>{bg ? "Alt за миниатюрата" : "Thumbnail alt"}<input value={form.thumbnailAlt} onChange={(event) => field("thumbnailAlt", event.target.value)} maxLength={180} required /></label>
          {language === "bg" && <><label>{bg ? "Основно изображение" : "Main image"}<input key={editorKey} type="file" accept="image/jpeg,image/png,image/webp" required={!article} onChange={(event) => selectImage(event.currentTarget, setHero)} /></label><label>{bg ? "Миниатюра" : "Thumbnail"}<input key={editorKey} type="file" accept="image/jpeg,image/png,image/webp" required={!article} onChange={(event) => selectImage(event.currentTarget, setThumbnail)} /><small className="form-hint">{bg ? "Препоръчително съотношение 2:1 за картата в блога." : "Recommended 2:1 ratio for the blog card."}</small></label></>}
          <div><label>{bg ? "Съдържание" : "Content"}</label><RichEditor key={editorKey} initial={form.html} onChange={(html) => field("html", html)} onImage={addImage} allowImage={language === "bg"} locale={locale} /></div>
          <button ref={submitButton} className="button button--orange" disabled={busy}>{busy ? (bg ? "Записване…" : "Saving…") : (bg ? "Запази" : "Save")}</button>
          <button type="button" className="button button--outline" disabled={busy} aria-label={bg ? "Отказ от редакцията" : "Cancel article editing"} onClick={() => window.location.assign(returnUrl)}>{bg ? "Отказ" : "Cancel"}</button>
          {article && <button type="button" className="button button--outline" disabled={busy} onClick={() => void remove(article)}>{bg ? "Изтрий статията" : "Delete article"}</button>}
        </form>
      </section>}</div></main>
  </div>;
}
