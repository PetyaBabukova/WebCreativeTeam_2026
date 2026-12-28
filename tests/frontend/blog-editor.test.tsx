import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { readFileSync } from "node:fs";
import { ObjectId } from "mongodb";
import { renderToStaticMarkup } from "react-dom/server";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { cleanHtml } from "@/server/blog/service";
import { BlogIndex, BlogDetail } from "@/components/BlogContent";
import BlogAdminScreen from "@/components/BlogAdminScreen";
import { BlogDetailAdminActions } from "@/components/BlogMotion";
import { appConfig, blogHexColor, blogHighlightColor, blogLinkUrl, blogTextColor } from "@/lib/config";
import { blogArticleUrl, blogEditorReturnUrl } from "@/lib/routing";
import type { Article } from "@/server/blog/service";

function sampleArticle(n: number): Article {
  const id = new ObjectId(`507f1f77bcf86cd7994390${n.toString().padStart(2, "0")}`);
  return { _id: id, slug: `example-${n}`, publishedAt: new Date("2026-10-29T12:00:00.000Z"), updatedAt: new Date("2026-10-29T12:00:00.000Z"), version: 1, createdBy: id, updatedBy: id, heroUrl: "/api/blog/images/hero.webp", thumbnailUrl: "/api/blog/images/thumb.webp", locales: { bg: { title: `Статия ${n}`, html: "<p>Съдържание.</p>", seoTitle: `Статия ${n}`, seoDescription: `Описание ${n}`, heroAlt: "Основно изображение", thumbnailAlt: "Миниатюра", updatedAt: new Date("2026-10-29T12:00:00.000Z") } } };
}

describe("public blog layout", () => {
  it("keeps the detail subtitle before the image in reading order", () => {
    const article = sampleArticle(5);
    const root = document.createElement("div");
    root.innerHTML = renderToStaticMarkup(<BlogDetail locale="bg" article={article} />);
    const header = root.querySelector(".blog-article__header");
    const hero = header?.querySelector(".blog-article__hero-row");
    expect(header?.querySelector("h1")?.compareDocumentPosition(hero!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(Array.from(hero?.children ?? [], (child) => child.className)).toEqual(["blog-article__subtitle", "blog-article__visual"]);

    article.locales.bg.seoDescription = "";
    root.innerHTML = renderToStaticMarkup(<BlogDetail locale="bg" article={article} />);
    expect(root.querySelectorAll(".blog-article__hero-row > *")).toHaveLength(1);
    expect(root.querySelector(".blog-article__hero-row > .blog-article__visual")).not.toBeNull();
  });
  it("shows equal cards in supplied newest-first order with one link each", () => {
    const first = sampleArticle(1);
    first.locales.bg.category = "Брандинг";
    const html = renderToStaticMarkup(<BlogIndex locale="bg" rows={[first, sampleArticle(2), sampleArticle(3)]} page={1} pages={2} />);
    const root = document.createElement("div"); root.innerHTML = html;
    expect(root.querySelectorAll(".blog-card--featured")).toHaveLength(0);
    expect(root.querySelectorAll(".blog-page__grid .blog-card")).toHaveLength(3);
    expect(root.querySelectorAll(".blog-card > a.blog-card__link")).toHaveLength(3);
    expect(root.querySelector(".blog-card:first-child .blog-card__link")?.getAttribute("href")).toContain("example-1");
    expect(root.querySelectorAll(".blog-card__copy time")).toHaveLength(3);
    expect(root.querySelectorAll(".blog-card__action")).toHaveLength(0);
    expect(root.querySelector(".blog-card:first-child .blog-card__title")?.textContent).toBe("Статия 1");
    expect(root.querySelectorAll(".blog-page__grid .blog-card__copy h3")).toHaveLength(3);
    expect(root.querySelector(".blog-card:first-child .blog-card__category")?.textContent).toBe("Брандинг");
    expect(root.querySelectorAll(".blog-card__category")).toHaveLength(1);
    expect(root.querySelector(".blog-page__grid img")?.getAttribute("src")).toBe("/api/blog/images/thumb.webp");
    expect(root.querySelectorAll(".blog-card img[alt='']")).toHaveLength(3);
    expect(root.querySelectorAll(".blog-card img[loading='eager']")).toHaveLength(3);
    expect(root.querySelectorAll(".blog-card img[fetchpriority='high']")).toHaveLength(1);
    expect(root.querySelector(".blog-page__archive > h2")?.classList.contains("sr-only")).toBe(true);
  });
  it("shows all page-two cards equally and uses legacy subtitle fallback on detail", () => {
    const nextPage = renderToStaticMarkup(<BlogIndex locale="bg" rows={[sampleArticle(3)]} page={2} pages={2} />);
    const detail = renderToStaticMarkup(<BlogDetail locale="bg" article={sampleArticle(3)} />);
    expect(nextPage).not.toContain("blog-card--featured");
    expect(nextPage).toContain("Статия 3");
    expect(detail).toContain("Описание 3");
    expect(detail).toContain('src="/api/blog/images/hero.webp"');
    expect(detail).toContain('alt="Основно изображение"');
  });
  it("shows the localized category once above the title and keeps the date below the article", () => {
    const article = sampleArticle(3);
    article.locales.bg.category = "Брандинг";
    article.locales.en = { ...article.locales.bg, title: "Example", category: undefined };
    const bg = document.createElement("div"); bg.innerHTML = renderToStaticMarkup(<BlogDetail locale="bg" article={article} />);
    const en = document.createElement("div"); en.innerHTML = renderToStaticMarkup(<BlogDetail locale="en" article={article} />);
    expect(bg.querySelectorAll(".blog-article__category")).toHaveLength(1);
    expect(bg.querySelector(".blog-article__header > h1")?.previousElementSibling?.textContent).toBe("Брандинг");
    expect(bg.querySelector(".blog-article__meta > time:only-child")?.getAttribute("datetime")).toBe(article.publishedAt.toISOString());
    expect(en.querySelector(".blog-article__header > .section-eyebrow--rule")).toBeNull();
    expect(en.querySelector(".blog-article__category")).toBeNull();
    article.locales.en.category = "  UI/UX  ";
    en.innerHTML = renderToStaticMarkup(<BlogDetail locale="en" article={article} />);
    expect(en.querySelector(".blog-article__category")?.textContent).toBe("UI/UX");
  });
  it("shows article actions only when the server has verified an administrator", () => {
    const article = sampleArticle(4);
    const publicHtml = renderToStaticMarkup(<BlogDetail locale="bg" article={article} />);
    const adminHtml = renderToStaticMarkup(<BlogDetail locale="bg" article={article} admin />);
    expect(publicHtml).not.toContain("blog-detail__admin");
    expect(adminHtml).toContain("Редактирай");
    expect(adminHtml).toContain("Изтрий");
    expect(adminHtml).toContain(`/admin/articles?edit=${article._id.toHexString()}&amp;lang=bg`);
  });
  it("retries a forbidden delete once and reports a version conflict", async () => {
    let deletes = 0;
    const request = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/csrf")) return Response.json({ csrf: "fresh-token" });
      if (init?.method === "DELETE") return new Response(null, { status: ++deletes === 1 ? 403 : 409 });
      throw new Error(`Unexpected request ${url}`);
    });
    vi.stubGlobal("fetch", request);
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    try {
      const { unmount } = render(<BlogDetailAdminActions locale="bg" id="507f1f77bcf86cd799439011" version={2} />);
      fireEvent.click(screen.getByRole("button", { name: "Изтрий" }));
      expect((await screen.findByRole("alert")).textContent).toContain("променена или изтрита");
      expect(deletes).toBe(2);
      expect(request.mock.calls.filter(([url]) => url.endsWith("/csrf"))).toHaveLength(2);
      unmount();
    } finally { confirm.mockRestore(); vi.unstubAllGlobals(); }
  });
});

describe("blog upload feedback", () => {
  const limits = appConfig.blog;
  const image = (size = 3) => new File([new Uint8Array(size)], "picture.png", { type: "image/png" });
  const choose = (input: HTMLElement, file: File) => fireEvent.change(input, { target: { files: [file] } });
  const submit = async () => { await act(async () => { fireEvent.submit(screen.getByLabelText(/^(Title|Заглавие)$/).closest("form")!); }); };
  async function editor(locale: "bg" | "en", write: (body: FormData) => Promise<Response>) {
    vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
    const row = { ...sampleArticle(3), _id: new ObjectId().toHexString() };
    const requests = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method) return write(init.body as FormData);
      if (url.endsWith("/csrf")) return Response.json({ csrf: "renewed" });
      return Response.json(url.endsWith("/admin") ? { articles: [row] } : { article: row });
    });
    vi.stubGlobal("fetch", requests);
    const { container, unmount } = render(<BlogAdminScreen locale={locale} base={appConfig.paths.admin} csrf="initial" />);
    await waitFor(() => expect(container.querySelector(".ql-image")).toBeInTheDocument());
    return { container, unmount, requests };
  }

  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it.each(["en", "bg"] as const)("keeps text and clears a rejected replacement and stale file in %s", async (locale) => {
    const submitted: FormData[] = [];
    await editor(locale, async (body) => { submitted.push(body); return new Response(null, { status: 409 }); });
    const main = screen.getByLabelText(/^(Main image|Основно изображение)$/);
    const thumb = screen.getByLabelText(/^(Thumbnail|Миниатюра)/, { selector: 'input[type="file"]' });
    const title = screen.getByLabelText(/^(Title|Заглавие)$/);
    fireEvent.change(title, { target: { value: "Запазен текст" } });
    choose(thumb, image());
    choose(main, image(limits.maxFileBytes));
    expect(screen.queryByRole("alert")).toBeNull();
    const large = image(limits.maxFileBytes + 1);
    for (const input of [main, thumb]) {
      choose(input, large);
      expect(screen.getByRole("alert")).toHaveTextContent(locale === "bg" ? "8,39 MB" : "8.39 MB");
      expect(input).toHaveFocus();
      expect(input).toHaveAttribute("aria-describedby", screen.getByRole("alert").id);
      expect(input).toHaveValue("");
      expect(title).toHaveValue("Запазен текст");
      await submit();
      expect(submitted.at(-1)?.has(input === main ? "hero" : "thumbnail")).toBe(false);
      if (input === main) expect(submitted[0].has("thumbnail")).toBe(true);
      choose(input, image());
      expect(screen.queryByRole("alert")).toBeNull();
    }
    await submit();
    expect(submitted.at(-1)?.get("hero")).toBeInstanceOf(File);
    expect(title).toHaveValue("Запазен текст");
    expect(screen.getByRole("alert")).toHaveTextContent(locale === "bg" ? "списъка със статии" : "article list");
  });

  it.each(["bg", "en"] as const)("maps only approved server responses to localized messages in %s", async (locale) => {
    let next: Response | null = null;
    await editor(locale, async () => { if (!next) throw new TypeError("disconnected"); return next; });
    const cases = [
      [413, "file_too_large", "8 MiB", "8 MiB"],
      [413, "processed_too_large", "След обработка", "processed image"],
      [413, "image_too_many_pixels", "24 мегапиксела", "24 megapixels"],
      [413, "too_many_images", "20 снимки", "20 images"],
      [413, "form_too_large", "20 MiB", "20 MiB"],
      [413, "field_too_large", "200 KiB", "200 KiB"],
      [413, "unknown", "отказа", "rejected"],
      [400, "invalid_image", "статична", "still JPEG"],
      [400, "translation_files", "За превода", "translation"],
      [400, "file_too_large", "Проверете", "Check the fields"],
      [415, "", "Проверете", "Check the fields"],
      [408, "", "потвърдим", "confirm"],
      [401, "", "Сесията е изтекла", "session expired"],
      [500, "", "Записът не успя", "Save failed"],
    ] as const;
    for (const [status, code, bg, en] of cases) {
      next = Response.json({ code, error: "private details" }, { status });
      await submit();
      const alert = screen.getByRole("alert");
      expect(alert).toHaveTextContent(locale === "bg" ? bg : en);
      expect(alert).not.toHaveTextContent("private details");
    }
    next = new Response("<html>Proxy</html>", { status: 413 });
    await submit();
    expect(screen.getByRole("alert")).toHaveTextContent(locale === "bg" ? "отказа" : "rejected");
    next = null;
    await submit();
    expect(screen.getByRole("alert")).toHaveTextContent(locale === "bg" ? "потвърдим" : "confirm");
    expect(screen.getByRole("button", { name: locale === "bg" ? "Запази" : "Save" })).toHaveFocus();
  });

  it("keeps the draft when the session expires during refresh and does not retry the write", async () => {
    const { requests } = await editor("en", async () => new Response(null, { status: 403 }));
    const title = screen.getByLabelText("Title");
    fireEvent.change(title, { target: { value: "Keep me" } });
    requests.mockResolvedValueOnce(new Response(null, { status: 403 })).mockResolvedValueOnce(new Response(null, { status: 401 }));
    await submit();
    expect(screen.getByRole("alert")).toHaveTextContent("session expired");
    expect(title).toHaveValue("Keep me");
    expect(requests.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
    expect(requests.mock.calls.at(-1)?.[0]).toBe(appConfig.paths.authApi + "/csrf");
  });

  it("reuses the create key across a single 403 refresh and a manual retry", async () => {
    const payloads: FormData[] = [];
    const { requests } = await editor("en", async (body) => {
      payloads.push(body);
      return new Response(null, { status: payloads.length === 1 ? 403 : 409 });
    });
    const form = screen.getByLabelText("Title").closest("form")!;
    await act(async () => { fireEvent.submit(form); fireEvent.submit(form); });
    expect(payloads).toHaveLength(2);
    expect(payloads[0]).toBe(payloads[1]);
    expect(new Headers(requests.mock.calls.at(-1)?.[1]?.headers).get("x-csrf-token")).toBe("renewed");
    await submit();
    expect(new Set(payloads.map((body) => body.get("createKey"))).size).toBe(1);
    fireEvent.click(screen.getByRole("button", { name: "New article" }));
    await submit();
    expect(payloads[3].get("createKey")).not.toBe(payloads[0].get("createKey"));
  });

  it.each(["bg", "en"] as const)("retries cleanup once and reports pending, complete and failed results in %s", async (locale) => {
    const row = { ...sampleArticle(8), _id: new ObjectId().toHexString(), pendingImageCleanup: ["pending"], cleanupStuck: true };
    const results = [403, 202, 200, 503];
    vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.endsWith("/cleanup")) return new Response(null, { status: results.shift() });
      if (url.endsWith("/csrf")) return Response.json({ csrf: "renewed" });
      return Response.json({ articles: [row] });
    }));
    render(<BlogAdminScreen locale={locale} base={appConfig.paths.admin} csrf="initial" />);
    const retry = await screen.findByRole("button", { name: /Retry cleanup|Повтори почистването/ });
    await act(async () => { fireEvent.click(retry); });
    expect(screen.getByRole("status")).toHaveTextContent(/still running|продължава/);
    await act(async () => { fireEvent.click(retry); });
    expect(screen.getByRole("status")).toHaveTextContent(/deleted|изтрити/);
    await act(async () => { fireEvent.click(retry); });
    expect(screen.getByRole("alert")).toHaveTextContent(/Retry failed|не успя/);
    expect(results).toHaveLength(0);
  });

  it("saves the existing version, all changed fields and no Bulgarian uploads with a translation", async () => {
    const submissions: FormData[] = [];
    await editor("en", async (body) => { submissions.push(body); return new Response(null, { status: 409 }); });
    choose(screen.getByLabelText("Main image"), image());
    fireEvent.click(screen.getByRole("button", { name: /Translate Статия/ }));
    await screen.findByText("English translation");
    expect(screen.queryByLabelText("Main image")).toBeNull();
    for (const label of ["Title", "Subtitle", "Category", "SEO title", "SEO description", "Main image alt", "Thumbnail alt"]) {
      fireEvent.change(screen.getByLabelText(label), { target: { value: "Updated " + label } });
    }
    await submit();
    expect(Object.fromEntries(submissions[0])).toMatchObject({ title: "Updated Title", subtitle: "Updated Subtitle",
      category: "Updated Category", seoTitle: "Updated SEO title", seoDescription: "Updated SEO description",
      heroAlt: "Updated Main image alt", thumbnailAlt: "Updated Thumbnail alt", locale: "en", version: "1" });
    expect(submissions[0].has("hero")).toBe(false);
    expect(screen.getByRole("alert")).toHaveTextContent("Copy your changes");
    expect(screen.getByLabelText("Title")).toHaveValue("Updated Title");
  });

  it("blocks an unavailable edit target without silently creating an article", async () => {
    vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.endsWith("/admin") ? Response.json({ articles: [] }) : new Response(null, { status: 404 })));
    const { container } = render(<BlogAdminScreen locale="en" base={appConfig.paths.admin} csrf="initial" editId={new ObjectId().toHexString()} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("could not load");
    expect(container.querySelector("form")).toBeNull();
  });

  it("counts normalized UTF-8 bytes and only the active images in the final HTML", async () => {
    const { default: Quill } = await import("quill");
    const payloads: FormData[] = [];
    const { container, unmount } = await editor("en", async (body) => { payloads.push(body); return new Response(null, { status: 409 }); });
    const quill = Quill.find(container.querySelector(".ql-container")!) as InstanceType<typeof Quill>;
    const toolbar = container.querySelector<HTMLButtonElement>(".ql-image")!;
    const original = window.URL;
    let counter = 0, selection = image();
    const revoke = vi.fn();
    class PreviewURL extends original {
      static createObjectURL() { return "blob:local-" + counter++; }
      static revokeObjectURL = revoke;
    }
    vi.stubGlobal("URL", PreviewURL);
    vi.spyOn(window, "prompt").mockReturnValue("description");
    vi.spyOn(quill, "getSelection").mockReturnValue({ index: 0, length: 0 });
    vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(function (this: HTMLInputElement) { choose(this, selection); });
    const add = () => fireEvent.click(toolbar);
    selection = image(limits.maxFileBytes + 1);
    add();
    expect(screen.getByRole("alert")).toHaveTextContent("8 MiB");
    expect(toolbar).toHaveFocus();
    expect(counter).toBe(0);
    selection = image();
    for (let i = 0; i < limits.maxImages + 1; i++) add();
    await submit();
    expect(screen.getByRole("alert")).toHaveTextContent("20 images");
    expect(payloads).toHaveLength(0);
    await act(async () => { quill.deleteText(1, limits.maxImages, "user"); });
    await submit();
    expect(payloads[0].get("html")).toContain('src="pending:inline-0"');
    expect(payloads[0].get("html")).not.toContain("blob:");
    expect(payloads[0].getAll("inline-0")).toHaveLength(1);
    expect(payloads[0].has("inline-1")).toBe(false);
    expect(revoke).not.toHaveBeenCalled();
    await act(async () => { quill.insertEmbed(0, "image", "blob:local-20", "user"); });
    await submit();
    expect(payloads[1].getAll("inline-0")).toHaveLength(1);
    expect(String(payloads[1].get("html")).match(/pending:inline-0/g)).toHaveLength(2);
    choose(screen.getByLabelText("Main image"), image(limits.maxFileBytes));
    choose(screen.getByLabelText(/^Thumbnail/, { selector: 'input[type="file"]' }), image(limits.maxFileBytes));
    selection = image(limits.maxTotalBytes - limits.maxFileBytes * 2);
    add();
    await submit();
    expect(screen.getByRole("alert")).toHaveTextContent("20 MiB");
    expect(payloads).toHaveLength(2);
    await act(async () => { quill.setText("я".repeat(limits.maxHtmlBytes / 2)); });
    await submit();
    expect(screen.getByRole("alert")).toHaveTextContent("200 KiB");
    unmount();
    expect(revoke).toHaveBeenCalledTimes(counter);
  }, 15000);

  // Navigation is not implemented in jsdom: record it on a window whose location only captures the call.
  function captureNavigation() {
    const assign = vi.fn();
    const { href, origin, protocol, host, hostname, port, pathname, search, hash } = window.location;
    vi.stubGlobal("window", Object.create(window, {
      location: { value: { assign, href, origin, protocol, host, hostname, port, pathname, search, hash } },
      IntersectionObserver: { value: globalThis.IntersectionObserver },
    }));
    return assign;
  }

  it("leaves the editor only after the server confirms the saved article", async () => {
    const answers = [Response.json({ code: "file_too_large" }, { status: 413 }), Response.json({ article: null }), Response.json({ article: { slug: "saved-article" } }, { status: 201 })];
    const sent: FormData[] = [];
    const { unmount } = await editor("bg", async (body) => { sent.push(body); return answers.shift()!; });
    fireEvent.change(screen.getByLabelText("Заглавие"), { target: { value: "Запазен текст" } });
    await submit();
    expect(screen.getByRole("alert")).toHaveTextContent("8 MiB");
    // A success status without the saved article does not prove the write: stay and say so.
    await submit();
    expect(screen.getByRole("alert")).toHaveTextContent("потвърдим");
    expect(screen.getByLabelText("Заглавие")).toHaveValue("Запазен текст");
    const assign = captureNavigation();
    await submit();
    expect(assign).toHaveBeenCalledExactlyOnceWith(blogArticleUrl("saved-article", "bg"));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "Записване…" })).toBeDisabled();
    expect(new Set(sent.map((body) => body.get("createKey"))).size).toBe(1);
    unmount();
  });

  it("retains a changed draft on a create conflict after a lost response", async () => {
    const attempts: FormData[] = [];
    const { unmount } = await editor("en", async (body) => {
      attempts.push(body);
      if (attempts.length === 1) throw new TypeError("Connection closed");
      return new Response(null, { status: 409 });
    });
    const assign = captureNavigation();
    const title = screen.getByLabelText("Title");
    fireEvent.change(title, { target: { value: "Original" } });
    await submit();
    expect(screen.getByRole("alert")).toHaveTextContent("could not confirm");
    fireEvent.change(title, { target: { value: "My later edit" } });
    await submit();
    expect(attempts.map((body) => body.get("title"))).toEqual(["Original", "My later edit"]);
    expect(attempts[1].get("createKey")).toBe(attempts[0].get("createKey"));
    expect(screen.getByRole("alert")).toHaveTextContent("check the article list in another tab");
    expect(title).toHaveValue("My later edit");
    expect(screen.getByRole("button", { name: "Save" })).toHaveFocus();
    expect(assign).not.toHaveBeenCalled();
    unmount();
  });

  it("returns from the editor without sending the article", async () => {
    const { requests, unmount } = await editor("en", async () => { throw new Error("No save expected"); });
    const assign = captureNavigation();
    fireEvent.click(screen.getByRole("button", { name: "Cancel article editing" }));
    expect(assign).toHaveBeenCalledExactlyOnceWith(blogEditorReturnUrl(null, false, "bg", "en"));
    expect(requests.mock.calls.every(([, init]) => !init?.method)).toBe(true);
    unmount();
  });

  it.each(["bg", "en"] as const)("reports list, address and missing translation failures without opening an editor in %s", async (locale) => {
    vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
    const row = { ...sampleArticle(4), _id: new ObjectId().toHexString() };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 500 })));
    const failed = render(<BlogAdminScreen locale={locale} base={appConfig.paths.admin} csrf="initial" />);
    expect(await screen.findByRole("alert")).toHaveTextContent(locale === "bg" ? "Статиите не се заредиха." : "Articles could not load.");
    failed.unmount();
    vi.stubGlobal("fetch", vi.fn(async (url: string) => Response.json(url.endsWith("/admin") ? { articles: [row] } : { article: row })));
    const invalid = render(<BlogAdminScreen locale={locale} base={appConfig.paths.admin} csrf="initial" invalidEdit />);
    expect(await screen.findByRole("alert")).toHaveTextContent(locale === "bg" ? "Невалиден адрес на статия." : "Invalid article address.");
    expect(invalid.container.querySelector("form")).toBeNull();
    invalid.unmount();
    // An English edit link for an article without a translation must not open an empty translation form.
    const missing = render(<BlogAdminScreen locale="en" base={appConfig.paths.admin} csrf="initial" editId={row._id} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Article or translation could not load.");
    expect(missing.container.querySelector("form")).toBeNull();
  });

  it("drops pasted embedded images and file-only clipboard data and inserts no image without alt text", async () => {
    const { default: Quill } = await import("quill");
    const originalBounds = Range.prototype.getBoundingClientRect;
    Range.prototype.getBoundingClientRect = () => ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 } as DOMRect);
    onTestFinished(() => { Range.prototype.getBoundingClientRect = originalBounds; });
    const { container } = await editor("en", async () => new Response(null, { status: 409 }));
    const quill = Quill.find(container.querySelector(".ql-container")!) as InstanceType<typeof Quill>;
    vi.spyOn(quill, "getSelection").mockReturnValue({ index: 0, length: 0 });
    const paste = (data?: { html?: string; plain?: string; files?: File[] }) => {
      const event = new Event("paste", { bubbles: true, cancelable: true });
      if (data) Object.defineProperty(event, "clipboardData", { value: {
        getData: (type: string) => type === "text/html" ? data.html ?? "" : type === "text/plain" ? data.plain ?? "" : "",
        files: data.files ?? [],
      } });
      quill.root.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(paste({ html: '<p>Text <img src="data:image/png;base64,AAAA"></p>', plain: "Kept" })).toBe(true);
    expect(quill.getText()).toBe("Kept\n");
    expect(quill.root.querySelector("img")).toBeNull();
    expect(paste({ html: "<img src='data:image/png;base64,AAAA'>" })).toBe(true);
    expect(paste({ files: [image()] })).toBe(true);
    paste();
    expect(quill.getText()).toBe("Kept\n");
    expect(quill.root.querySelector("img")).toBeNull();
    const prompt = vi.spyOn(window, "prompt").mockReturnValue("   ");
    vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(function (this: HTMLInputElement) { choose(this, image()); });
    fireEvent.click(container.querySelector(".ql-image")!);
    expect(prompt).toHaveBeenCalledOnce();
    expect(quill.root.querySelector("img")).toBeNull();
  });

  it("edits, removes, cancels and inserts links from the cursor position", async () => {
    const { default: Quill } = await import("quill");
    const originalBounds = Range.prototype.getBoundingClientRect;
    Range.prototype.getBoundingClientRect = () => ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 } as DOMRect);
    try {
      const { container } = await editor("en", async () => new Response(null, { status: 409 }));
      const quill = Quill.find(container.querySelector(".ql-container")!) as InstanceType<typeof Quill>;
      const linkButton = container.querySelector<HTMLButtonElement>(".ql-link")!;
      const links = () => quill.getContents().ops.filter((op) => op.attributes?.link).map((op) => [op.insert, op.attributes!.link]);
      await act(async () => { quill.setContents([{ insert: "Go here", attributes: { link: "/contacts" } }, { insert: " tail\n" }], "silent"); });
      // A cursor right after a link edits the whole link, not a new empty one.
      await act(async () => { quill.setSelection(7, 0, "silent"); fireEvent.click(linkButton); });
      expect(screen.getByLabelText("Link address")).toHaveValue("/contacts");
      expect(screen.queryByLabelText("Link text")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Remove link" }));
      expect(links()).toEqual([]);
      expect(screen.queryByLabelText("Link address")).toBeNull();
      await act(async () => { quill.setSelection(quill.getLength() - 1, 0, "silent"); fireEvent.click(linkButton); });
      const address = screen.getByLabelText("Link address");
      fireEvent.change(address, { target: { value: "/faq" } });
      fireEvent.click(screen.getByRole("button", { name: "Apply link" }));
      expect(screen.getByRole("alert")).toHaveTextContent("Enter link text.");
      fireEvent.change(screen.getByLabelText("Link text"), { target: { value: " FAQ " } });
      fireEvent.keyDown(address, { key: "a" });
      expect(links()).toEqual([]);
      fireEvent.keyDown(address, { key: "Enter" });
      expect(links()).toEqual([["FAQ", "/faq"]]);
      await act(async () => { quill.setSelection(0, 2, "silent"); fireEvent.click(linkButton); });
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(screen.queryByLabelText("Link address")).toBeNull();
      expect(links()).toEqual([["FAQ", "/faq"]]);
    } finally { Range.prototype.getBoundingClientRect = originalBounds; }
  });

  it("explains each failed deletion and warns before discarding an open edit", async () => {
    const row = { ...sampleArticle(9), _id: new ObjectId().toHexString() };
    const deletes = [401, 403, 403, 500, 409];
    let listCalls = 0;
    vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
    const request = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "DELETE") return new Response(null, { status: deletes.shift() });
      if (url.endsWith("/csrf")) return Response.json({ csrf: "renewed" });
      if (url.endsWith("/admin")) return ++listCalls > 1 ? new Response(null, { status: 503 }) : Response.json({ articles: [row] });
      return Response.json({ article: row });
    });
    vi.stubGlobal("fetch", request);
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    render(<BlogAdminScreen locale="en" base={appConfig.paths.admin} csrf="initial" />);
    const remove = await screen.findByRole("button", { name: "Delete Статия 9" });
    fireEvent.click(remove);
    expect(confirm.mock.calls[0][0]).not.toContain("Unsaved changes");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Edit Статия 9" })); });
    await screen.findByRole("heading", { name: "Edit" });
    fireEvent.click(remove);
    expect(confirm.mock.calls[1][0]).toContain("Unsaved changes");
    expect(request.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(false);
    confirm.mockReturnValue(true);
    for (const message of ["Your session expired.", "Access denied.", "Delete failed.", "Reload the page."]) {
      await act(async () => { fireEvent.click(remove); });
      expect(screen.getByRole("alert")).toHaveTextContent(message);
    }
    expect(deletes).toHaveLength(0);
    expect(screen.getByLabelText("Title")).toHaveValue(row.locales.bg.title);
  });
});

describe("Quill article formats", () => {
  it("returns from editing to the existing detail or the public blog list", () => {
    expect(blogEditorReturnUrl("example", true, "en", "en")).toBe("/blog/example/en");
    expect(blogEditorReturnUrl("example", false, "en", "en")).toBe("/blog/example/bg");
    expect(blogEditorReturnUrl(null, false, "bg", "en")).toBe("/blog/en");
  });
  it("validates the shared color palette and safe link destinations", () => {
    expect(blogTextColor("rgb(23, 76, 56)")).toBe("#174c38");
    expect(blogTextColor("rgb(255, 0, 0)")).toBeNull();
    expect(blogTextColor("var(--color-green)")).toBe("var(--color-green)");
    expect(blogTextColor("var(--brand-orange)")).toBe("var(--brand-orange)");
    expect(blogTextColor("var(--brand-green)")).toBe("var(--brand-green)");
    expect(blogTextColor("var(--color-lime)")).toBe("var(--color-lime)");
    expect(blogTextColor("var(--brand-orange, red)")).toBeNull();
    expect(blogTextColor("var(--brand-orange) !important")).toBeNull();
    expect(blogTextColor("var(--BRAND-orange)")).toBeNull();
    expect(blogHexColor("rgb(255, 102, 0)")).toBe("#ff6600");
    expect(blogHexColor("rgb(300, 102, 0)")).toBeNull();
    expect(blogTextColor("var(--COLOR-green)")).toBeNull();
    expect(blogHighlightColor("var(--brand-orange)")).toBe("var(--brand-orange)");
    expect(blogHighlightColor("var(--color-green)")).toBeNull();
    expect(blogLinkUrl("https://example.com/path")).toBe("https://example.com/path");
    expect(blogLinkUrl("https://example.com/a b")).toBe("https://example.com/a%20b");
    expect(blogLinkUrl("mailto:team@example.com")).toBe("mailto:team@example.com");
    for (const url of ["/contacts", "/contacts/bg", "/blog/article/en?page=2#details", "/контакти"]) expect(blogLinkUrl(url)).toBe(url);
    for (const url of ["www.example.com", "tel:+359123", "javascript:alert(1)", "https://user:pass@example.com", "https://example.com/\u200bpath", "//evil.com", "/.//evil.com", "/%2e//evil.com", "/..//evil.com", "/blog/../..//evil.com", "/%2E%2E/x", "/a/%2F/b", "/.", "/%2f%2fevil.com", "/%5cevil.com", "/\\evil.com", "/foo bar", "/foo%0abar", "/bad%zz"]) expect(blogLinkUrl(url)).toBeNull();
  });
  it("keeps every editor token backed by a global six-digit color", () => {
    const css = readFileSync("styles/globals.css", "utf8");
    for (const { value } of [...appConfig.blog.globalTextColors, ...appConfig.blog.highlightColors]) {
      const name = value.slice(4, -1);
      const match = new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6});`).exec(css);
      expect(match, `${name} must resolve to a global hex color for paste mapping`).not.toBeNull();
    }
  });
  it("exports bullet lists and code blocks as semantic HTML", async () => {
    const { default: Quill } = await import("quill");
    const host = document.createElement("div");
    document.body.append(host);
    const editor = new Quill(host);
    editor.setContents([
      { insert: "Bullet" }, { insert: "\n", attributes: { list: "bullet" } },
      { insert: "Code" }, { insert: "\n", attributes: { "code-block": true } },
    ]);
    const html = editor.getSemanticHTML();
    expect(html).toContain("<ul>");
    expect(html).toContain("<pre");
    const saved = cleanHtml(html, new ObjectId("507f1f77bcf86cd799439011"));
    expect(saved).toContain("<ul>");
    expect(saved).toContain("<pre");
    host.remove();
  });
  it("keeps image alt text when exporting HTML", async () => {
    const { default: Quill } = await import("quill");
    const host = document.createElement("div");
    document.body.append(host);
    const editor = new Quill(host);
    editor.insertText(0, "Image: ");
    editor.insertEmbed(7, "image", "https://example.test/image.webp");
    const image = editor.root.querySelector("img");
    expect(image).not.toBeNull();
    image!.alt = "Article illustration";
    expect(editor.getSemanticHTML()).toContain('alt="Article illustration"');
    host.remove();
  });
  it("preserves palette colors on formatted text and links, but removes unsafe styles and URLs", () => {
    const id = new ObjectId("507f1f77bcf86cd799439011");
    const html = cleanHtml('<p><strong style="color: rgb(23, 76, 56)">Bold</strong> <em style="color: #174a87">Emphasis</em> <a href="https://example.com/" style="color: #8f2938">Link</a> <span style="color: red; background: url(javascript:alert(1))">Unsafe color</span> <a href="javascript:alert(1)">Unsafe link</a></p>', id);
    expect(html).toContain('color:rgb(23, 76, 56)');
    expect(html).toContain('color:#174a87');
    expect(html).toContain('color:#8f2938');
    expect(html).toContain('href="https://example.com/"');
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('background:');
    expect(html).not.toContain('color:red');
  });
  it("round trips colored bold and linked text through Quill and the sanitizer", async () => {
    const { default: Quill } = await import("quill");
    const first = document.createElement("div");
    const second = document.createElement("div");
    document.body.append(first, second);
    const editor = new Quill(first);
    editor.setContents([
      { insert: "Bold", attributes: { bold: true, color: "#174c38" } },
      { insert: " " },
      { insert: "Link", attributes: { link: "https://example.com/", color: "#174a87" } },
      { insert: "\n" },
    ]);
    const saved = cleanHtml(editor.getSemanticHTML(), new ObjectId("507f1f77bcf86cd799439011"));
    const reopened = new Quill(second);
    reopened.clipboard.dangerouslyPasteHTML(saved);
    expect(reopened.getFormat(0, 4).color).toBe("#174c38");
    expect(reopened.getFormat(5, 4).link).toBe("https://example.com/");
    expect(reopened.getFormat(5, 4).color).toBe("#174a87");
    first.remove(); second.remove();
  });
  it("keeps global text and highlight tokens on bold text and links", async () => {
    const { default: Quill } = await import("quill");
    const first = document.createElement("div");
    const second = document.createElement("div");
    document.body.append(first, second);
    const editor = new Quill(first);
    editor.setContents([
      { insert: "Bold", attributes: { bold: true, color: "var(--brand-orange)" } },
      { insert: " " },
      { insert: "Link", attributes: { link: "https://example.com/", color: "var(--brand-green)", background: "var(--color-lime)" } },
      { insert: "\n" },
    ]);
    const saved = cleanHtml(editor.getSemanticHTML(), new ObjectId("507f1f77bcf86cd799439011"));
    expect(saved).toContain("var(--brand-orange)");
    expect(saved).toContain("var(--brand-green)");
    expect(saved).toContain("var(--color-lime)");
    expect(saved).toContain('href="https://example.com/"');
    const reopened = new Quill(second);
    reopened.clipboard.dangerouslyPasteHTML(saved);
    expect(reopened.getFormat(0, 4)).toMatchObject({ color: "var(--brand-orange)", bold: true });
    expect(reopened.getFormat(5, 4)).toMatchObject({ link: "https://example.com/", color: "var(--brand-green)", background: "var(--color-lime)" });
    first.remove(); second.remove();
  });
  it("rejects unsupported CSS tokens and properties during sanitization", () => {
    const saved = cleanHtml('<p><span style="color: var(--COLOR-green); background-color: var(--unknown); position: fixed">Unsafe</span> <span style="color: var(--brand-orange, red)">Fallback</span> <span style="color: var(--brand-orange) !important">Important</span> <a href="https://example.com" style="color: var(--brand-orange); background-color: var(--brand-green); position: fixed">Safe</a> <a href="javascript:alert(1)" style="color: var(--brand-orange)">Invalid colored link</a></p>', new ObjectId("507f1f77bcf86cd799439011"));
    expect(saved).not.toContain("--COLOR-green");
    expect(saved).not.toContain("--unknown");
    expect(saved).not.toContain("--brand-orange, red");
    expect(saved).not.toContain("!important");
    expect(saved).not.toContain("position:");
    expect(saved).toContain("var(--brand-orange)");
    expect(saved).toContain("var(--brand-green)");
    expect(saved).toContain('<span style="color:var(--brand-orange)">Invalid colored link</span>');
  });
  it("keeps a Quill link through export and server sanitization", async () => {
    const { default: Quill } = await import("quill");
    const host = document.createElement("div");
    document.body.append(host);
    const editor = new Quill(host);
    editor.insertText(0, "Example", { link: "https://example.com/" });
    const saved = cleanHtml(editor.getSemanticHTML(), new ObjectId("507f1f77bcf86cd799439011"));
    expect(saved).toContain('href="https://example.com/"');
    expect(saved).toContain('rel="noopener noreferrer"');
    host.remove();
  });
  it("applies a link without submitting the outer article form", async () => {
    const { default: Quill } = await import("quill");
    const request = vi.fn(async (url: string, init?: RequestInit) => {
      if (!url.endsWith("/admin") || init?.method) throw new Error(`Unexpected request ${url}`);
      return new Response(JSON.stringify({ articles: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", request);
    vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
    try {
      const { container, unmount } = render(<BlogAdminScreen locale="bg" base="/admin" csrf="test" />);
      await waitFor(() => expect(container.querySelector(".ql-link")).not.toBeNull());
      const linkButton = container.querySelector(".ql-link");
      expect(linkButton).toHaveAttribute("aria-label", "Добави или редактирай линк");
      const hintId = linkButton?.getAttribute("aria-describedby");
      expect(hintId).toBeTruthy();
      expect(document.getElementById(hintId!)).toHaveTextContent(/За линк маркирайте текст или поставете курсора/);
      expect(screen.getByRole("button", { name: "Отказ от редакцията" })).toHaveAttribute("type", "button");
      expect(container.querySelector('.ql-color .ql-picker-item[data-value="var(--brand-orange)"]')).toHaveAttribute("aria-label", "Бранд оранжево");
      expect(container.querySelector('.ql-background .ql-picker-item[data-value="var(--brand-orange)"]')).toHaveAttribute("aria-label", "Маркиране: Бранд оранжево");
      expect(screen.getByText(/Ярките цветове може да са трудно четими/)).not.toBeNull();
      fireEvent.click(linkButton!);
      expect(container.querySelectorAll("form")).toHaveLength(1);
      fireEvent.change(screen.getByLabelText("Текст на линка"), { target: { value: "Example" } });
      const address = screen.getByLabelText("Адрес на линка");
      expect(address).toHaveAttribute("aria-describedby", hintId);
      fireEvent.change(address, { target: { value: "//evil.com" } });
      fireEvent.click(screen.getByRole("button", { name: "Добави линк" }));
      const error = screen.getByRole("alert");
      expect(error).toHaveTextContent("/contacts");
      expect(address.getAttribute("aria-describedby")?.split(" ")).toEqual([hintId, error.id]);
      fireEvent.change(address, { target: { value: "/contacts" } });
      fireEvent.click(screen.getByRole("button", { name: "Добави линк" }));
      expect(container.querySelector('.ql-editor a[href="/contacts"]')?.textContent).toBe("Example");
      const editor = Quill.find(container.querySelector(".ql-container")!);
      if (!(editor instanceof Quill)) throw new Error("Editor did not initialize");
      expect(editor.getContents().ops.some((op) => op.attributes?.link === "/contacts")).toBe(true);
      const saved = cleanHtml(editor.getSemanticHTML(), new ObjectId("507f1f77bcf86cd799439011"));
      expect(saved).toContain('href="/contacts"');
      expect(saved).not.toContain('target="_blank"');
      editor.setText("", "silent");
      editor.clipboard.dangerouslyPasteHTML(saved, "silent");
      expect(editor.getContents().ops.some((op) => op.attributes?.link === "/contacts")).toBe(true);
      expect(cleanHtml(editor.getSemanticHTML(), new ObjectId("507f1f77bcf86cd799439011"))).toBe(saved);
      expect(request.mock.calls.every(([, init]) => !init?.method)).toBe(true);
      unmount();
    } finally { vi.unstubAllGlobals(); }
  });
  it("applies brand orange from the text picker in both editor languages", async () => {
    const { default: Quill } = await import("quill");
    const originalBounds = Range.prototype.getBoundingClientRect;
    Range.prototype.getBoundingClientRect = () => ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 } as DOMRect);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ articles: [] })));
    vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
    try {
      for (const locale of ["bg", "en"] as const) {
        const { container, unmount } = render(<BlogAdminScreen locale={locale} base="/admin" csrf="test" />);
        try {
          await waitFor(() => expect(container.querySelector(".ql-container")).not.toBeNull());
          const quill = Quill.find(container.querySelector(".ql-container")!);
          if (!(quill instanceof Quill)) throw new Error("Editor did not initialize");
          const linkButton = container.querySelector(".ql-link");
          expect(linkButton).toHaveAttribute("aria-label", locale === "bg" ? "Добави или редактирай линк" : "Add or edit link");
          expect(document.getElementById(linkButton?.getAttribute("aria-describedby") ?? "")).toHaveTextContent(locale === "bg" ? "Не пишете HTML тагове." : "Do not type HTML tags.");
          const swatch = container.querySelector<HTMLElement>('.ql-color .ql-picker-item[data-value="var(--brand-orange)"]');
          expect(swatch).toHaveAttribute("aria-label", locale === "bg" ? "Бранд оранжево" : "Brand orange");
          quill.insertText(0, "Orange", "user");
          quill.setSelection(0, 6, "silent");
          fireEvent.click(swatch!);
          expect(quill.getFormat(0, 6).color).toBe("var(--brand-orange)");
          expect(swatch).toHaveClass("ql-selected");
          quill.removeFormat(0, 6, "user");
          expect(quill.getFormat(0, 6).color).toBeUndefined();
        } finally { unmount(); }
      }
    } finally { Range.prototype.getBoundingClientRect = originalBounds; vi.unstubAllGlobals(); }
  });
  it("filters pasted colors and links through the editor matcher", async () => {
    const { default: Quill } = await import("quill");
    document.documentElement.style.setProperty("--brand-orange", "#ff6600");
    const request = vi.fn(async () => Response.json({ articles: [] }));
    vi.stubGlobal("fetch", request);
    vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
    try {
      const { container, unmount } = render(<BlogAdminScreen locale="bg" base="/admin" csrf="test" />);
      await waitFor(() => expect(container.querySelector(".ql-container")).not.toBeNull());
      const quill = Quill.find(container.querySelector(".ql-container")!);
      if (!(quill instanceof Quill)) throw new Error("Editor did not initialize");
      const delta = quill.clipboard.convert({ html: '<p><span style="color: var(--color-green); background-color: var(--brand-orange)">Allowed</span> <span style="color: rgb(255, 102, 0)">Orange RGB</span> <span style="color: #ff6600">Orange hex</span> <span style="background-color: rgb(255, 102, 0)">Orange highlight</span> <span style="color: var(--unknown); background-color: var(--unknown)">Unknown</span> <a href="javascript:alert(1)">Unsafe link</a></p>', text: "" });
      const allowed = delta.ops.find((op) => op.insert === "Allowed");
      const unknown = delta.ops.find((op) => op.insert === "Unknown");
      const unsafe = delta.ops.find((op) => op.insert === "Unsafe link");
      expect(allowed?.attributes).toMatchObject({ color: "var(--color-green)", background: "var(--brand-orange)" });
      expect(delta.ops.find((op) => op.insert === "Orange RGB")?.attributes?.color).toBe("var(--brand-orange)");
      expect(delta.ops.find((op) => op.insert === "Orange hex")?.attributes?.color).toBe("var(--brand-orange)");
      expect(delta.ops.find((op) => op.insert === "Orange highlight")?.attributes?.background).toBe("var(--brand-orange)");
      expect(unknown?.attributes?.color).toBeUndefined();
      expect(unknown?.attributes?.background).toBeUndefined();
      expect(unsafe?.attributes?.link).toBeUndefined();
      unmount();
    } finally { document.documentElement.style.removeProperty("--brand-orange"); vi.unstubAllGlobals(); }
  });
  it("opens the first English translation from the administrator list", async () => {
    const article = sampleArticle(5);
    const row = { ...article, _id: article._id.toHexString() };
    const request = vi.fn(async (url: string) => new Response(JSON.stringify(url.endsWith("/admin") ? { articles: [row] } : { article: row }), { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", request);
    vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
    try {
      const { unmount } = render(<BlogAdminScreen locale="bg" base="/admin" csrf="test" />);
      fireEvent.click(await screen.findByRole("button", { name: "Превод на Статия 5" }));
      expect(await screen.findByRole("heading", { name: "Английски превод" })).not.toBeNull();
      expect((screen.getByLabelText("Заглавие") as HTMLInputElement).value).toBe("");
      unmount();
    } finally { vi.unstubAllGlobals(); }
  });
  it("sends the edited category and keeps the logo linked to the localized home page", async () => {
    const article = sampleArticle(5);
    const row = { ...article, _id: article._id.toHexString() };
    const request = vi.fn(async (url: string, init?: RequestInit) => init?.method === "PUT"
      ? new Response(null, { status: 409 })
      : Response.json(url.endsWith("/admin") ? { articles: [row] } : { article: row }));
    vi.stubGlobal("fetch", request);
    vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
    try {
      const { container, unmount } = render(<BlogAdminScreen locale="bg" base="/admin" csrf="test" />);
      expect(container.querySelector(".auth-header a")?.getAttribute("href")).toBe("/bg");
      expect(container.querySelector(".auth-header a")?.getAttribute("aria-label")).toContain("начало");
      fireEvent.click(await screen.findByRole("button", { name: "Редактирай Статия 5" }));
      const category = await screen.findByLabelText("Категория");
      fireEvent.change(category, { target: { value: "Брандинг" } });
      fireEvent.submit(container.querySelector("form")!);
      await waitFor(() => expect(request.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(true));
      const submitted = request.mock.calls.find(([, init]) => init?.method === "PUT")?.[1]?.body as FormData;
      expect(submitted.get("category")).toBe("Брандинг");
      unmount();
    } finally { vi.unstubAllGlobals(); }
  });
  it("uses one confirmation while refreshing CSRF for a pending admin deletion", async () => {
    const article = sampleArticle(6);
    const row = { ...article, _id: article._id.toHexString() };
    let deletes = 0;
    const request = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "DELETE") return ++deletes === 1 ? new Response(null, { status: 403 }) : Response.json({ state: "deleting", remainingCount: 0 }, { status: 202 });
      if (url.endsWith("/csrf")) return Response.json({ csrf: "fresh" });
      return url.endsWith("/admin") ? Response.json({ articles: [row] }) : Response.json({ article: row });
    });
    vi.stubGlobal("fetch", request);
    vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    try {
      const { unmount } = render(<BlogAdminScreen locale="bg" base="/admin" csrf="test" />);
      fireEvent.click(await screen.findByRole("button", { name: "Редактирай Статия 6" }));
      fireEvent.click(await screen.findByRole("button", { name: "Изтрий статията" }));
      await waitFor(() => expect(deletes).toBe(2));
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(request.mock.calls.filter(([, init]) => init?.method === "DELETE").map(([, init]) => (init?.headers as Record<string, string>)["x-csrf-token"])).toEqual(["test", "fresh"]);
      expect(screen.queryByRole("button", { name: "Повтори изтриването" })).toBeNull();
      unmount();
    } finally { confirm.mockRestore(); vi.unstubAllGlobals(); }
  });
  it("deletes the selected admin-list row without opening it and refreshes after a conflict", async () => {
    const first = sampleArticle(8);
    const second = { ...sampleArticle(9), version: 3 };
    const rows = [first, second].map((item) => ({ ...item, _id: item._id.toHexString() }));
    const request = vi.fn(async (url: string, init?: RequestInit) => init?.method === "DELETE"
      ? new Response(null, { status: 409 })
      : Response.json({ articles: rows }));
    vi.stubGlobal("fetch", request);
    vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    try {
      const { unmount } = render(<BlogAdminScreen locale="bg" base="/admin" csrf="test" />);
      fireEvent.click(await screen.findByRole("button", { name: "Изтрий Статия 9" }));
      expect((await screen.findByRole("alert")).textContent).toContain("Списъкът е обновен");
      const deletion = request.mock.calls.find(([, init]) => init?.method === "DELETE");
      expect(deletion?.[0]).toContain(second._id.toHexString());
      expect(JSON.parse(String(deletion?.[1]?.body))).toEqual({ version: 3 });
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(confirm.mock.calls[0][0]).toContain("Статия 9");
      expect(request.mock.calls.filter(([url, init]) => url.endsWith("/admin") && init?.method !== "DELETE")).toHaveLength(2);
      unmount();
    } finally { confirm.mockRestore(); vi.unstubAllGlobals(); }
  });
  it("reports an expired session when CSRF refresh returns 401 during list deletion", async () => {
    const article = sampleArticle(8);
    const row = { ...article, _id: article._id.toHexString() };
    const request = vi.fn(async (url: string, init?: RequestInit) => init?.method === "DELETE"
      ? new Response(null, { status: 403 })
      : url.endsWith("/csrf") ? new Response(null, { status: 401 }) : Response.json({ articles: [row] }));
    vi.stubGlobal("fetch", request);
    vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    try {
      const { unmount } = render(<BlogAdminScreen locale="bg" base="/admin" csrf="test" />);
      fireEvent.click(await screen.findByRole("button", { name: "Изтрий Статия 8" }));
      expect((await screen.findByRole("alert")).textContent).toContain("Сесията е изтекла");
      expect(request.mock.calls.filter(([, init]) => init?.method === "DELETE")).toHaveLength(1);
      expect(confirm).toHaveBeenCalledTimes(1);
      unmount();
    } finally { confirm.mockRestore(); vi.unstubAllGlobals(); }
  });
  it("retries image cleanup without deleting an active article", async () => {
    const article = sampleArticle(7);
    const row = { ...article, _id: article._id.toHexString(), pendingImageCleanup: ["unused.webp"] };
    const request = vi.fn(async (_url: string, init?: RequestInit) => init?.method === "POST"
      ? Response.json({ complete: true, remainingCount: 0 })
      : Response.json({ articles: [row] }));
    vi.stubGlobal("fetch", request);
    vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
    try {
      const { unmount } = render(<BlogAdminScreen locale="bg" base="/admin" csrf="test" />);
      fireEvent.click(await screen.findByRole("button", { name: "Повтори почистването" }));
      expect((await screen.findByRole("status")).textContent).toContain("Старите снимки са изтрити");
      expect(request.mock.calls.some(([url, init]) => url.endsWith("/cleanup") && init?.method === "POST")).toBe(true);
      unmount();
    } finally { vi.unstubAllGlobals(); }
  });
});
