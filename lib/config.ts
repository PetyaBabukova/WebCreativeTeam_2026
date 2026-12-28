export const locales = ["bg", "en"] as const;
export type Locale = (typeof locales)[number];

export function isLocale(value: string): value is Locale {
  return (locales as readonly string[]).includes(value);
}

const privacyPhone = "0887454509";

export const appConfig = {
  defaultPort: 3000,
  contactEmail: "info@webcreativeteam.com",
  legalName: "Уеб Криейтив Тиим ЕООД",
  contactPhones: ["0889912671", privacyPhone],
  privacyPhone,
  contactPhoneCountryCode: "+359",
  privacyAuthorityUrl: "https://cpdp.bg/",
  contact: {
    serviceSlugs: ["ai-automation", "seo-geo", "digital-marketing", "branding", "web-solutions"],
    diagnosticSlug: "free-diagnostic",
    messageMaxLength: 2000,
    nameMaxLength: 100,
    emailMaxLength: 254,
    phoneMaxLength: 30,
    websiteMaxLength: 2048,
    budgetMaxLength: 100,
    rateLimit: 5,
    rateWindowMilliseconds: 15 * 60 * 1000,
    captchaTokenMaxLength: 4096,
    captchaAttemptLimit: 10,
    captchaBucketLimit: 10000,
    captchaGlobalAttemptLimit: 120,
    captchaConcurrentLimit: 20,
    contactGlobalSendLimit: 30,
    captchaVerifyTimeoutMilliseconds: 5000,
    captchaScriptTimeoutMilliseconds: 12000,
    requestTimeoutMilliseconds: 30000,
    notificationLoadingDelayMilliseconds: 250,
    notificationDurationMilliseconds: 12000,
    captchaScriptUrl: "https://www.google.com/recaptcha/api.js",
    captchaVerifyUrl: "https://www.google.com/recaptcha/api/siteverify",
    captchaCspScriptSources: ["https://www.google.com/recaptcha/", "https://www.gstatic.com/recaptcha/"],
    captchaCspFrameSources: ["'self'", "https://www.google.com/recaptcha/", "https://recaptcha.google.com/recaptcha/"],
    captchaCspConnectSources: ["https://www.google.com/recaptcha/"],
  },
  brandLogoPath: "/logo_2026_DARK_HORIZONTAL.svg",
  // One deadline for the early boot script and the About client: past it the hero is shown statically.
  aboutIntro: { deadlineMilliseconds: 6000, counterMinimumMilliseconds: 1200 },
  // Prepared team portraits (scripts/about-team-assets.mjs): <id>-color.webp, <id>-depth.webp, <id>-portrait.webp.
  // eyeLine: eye height as a share of each prepared portrait from the top (measured on the -color images); the team
  // scene aligns every portrait on the reference. A member without an entry is taken to be at the reference.
  // autoAdvanceMilliseconds: with the team stage pinned and no input this long, the next member comes (owner, 30 Nov 2026).
  aboutTeam: { assetPath: "/images/about/team", autoAdvanceMilliseconds: 6000, eyeLine: { reference: .34, members: { petya: .51, stefan: .37, poli: .25 } as Record<string, number> } },
  socialProfiles: {
    linkedin: "https://www.linkedin.com/company/webcreativeteam",
    facebook: "https://www.facebook.com/webcreativeteam",
    instagram: null,
    youtube: "https://www.youtube.com/@WebCreativeTeam",
    tiktok: null,
  },
  listenHost: "0.0.0.0",
  shutdownMilliseconds: 25_000,
  localHost: "localhost",
  testHost: "127.0.0.1",
  testPort: 3100,
  localeCookie: {
    name: "wct_locale",
    maxAgeSeconds: 2592000,
    path: "/",
    sameSite: "Lax",
  },
  cookieChoice: {
    name: "wct_cookie_choice",
    version: "v1",
    maxAgeSeconds: 15552000,
    path: "/",
    sameSite: "Lax",
    eventName: "wct-cookie-choice-change",
  },
  paths: {
    root: "/",
    about: "/about",
    blog: "/blog",
    legacyArticles: "/articles",
    faq: "/faq",
    portfolio: "/portfolio",
    contacts: "/contacts",
    privacy: "/privacy",
    cookies: "/cookies",
    services: "/services",
    offers: "/servicess/offers",
    health: "/healthz",
    api: "/api",
    admin: "/admin",
    users: "/users",
    authApi: "/api/auth",
    contactApi: "/api/contact",
    newsletterApi: "/api/newsletter",
    blogApi: "/api/blog",
    newsletterConfirm: "/newsletter/confirm",
    newsletterDecline: "/newsletter/decline",
  },
  database: {
    serverSelectionTimeoutMS: 4000,
    connectTimeoutMS: 4000,
    waitQueueTimeoutMS: 5000,
    socketTimeoutMS: 15000,
    transactionBudgetMS: 10000,
    maxCommitTimeMS: 10000,
  },
  auth: {
    operations: {
      paths: { login: "/login", forgot: "/forgot", invite: "/invite", email: "/email/change", reactivate: "/administrators/reactivate" },
      keyHeader: "Idempotency-Key",
      contextHeader: "X-WCT-Request-Context",
      timeHeader: "X-WCT-Operation-Time",
      httpSeconds: 15 * 60,
      operatorSeconds: 60 * 60,
      clockSkewSeconds: 120,
      retentionSeconds: 24 * 60 * 60,
      privateLimit: 15,
      operatorLimit: 10,
      alertInterval: 120,
    },
    cookieName: "__Host-wct_admin",
    developmentCookieName: "wct_admin_dev",
    idleSeconds: 12 * 60 * 60,
    absoluteSeconds: 2 * 24 * 60 * 60,
    activityWriteSeconds: 5 * 60,
    statusRetryMilliseconds: 10 * 1000,
    statusRetryMaxMilliseconds: 2 * 60 * 1000,
    reauthSeconds: 5 * 60,
    invitationStatusPollMilliseconds: 30 * 1000,
    invitationStatusPollMaxMilliseconds: 2 * 60 * 1000,
    invitationStatusUnknownSeconds: 60 * 60,
    invitationSeconds: 48 * 60 * 60,
    resetSeconds: 30 * 60,
    tokenBytes: 32,
    auditRetentionSeconds: 90 * 24 * 60 * 60,
    outboxRetentionSeconds: 48 * 60 * 60,
    outboxLeaseSeconds: 5 * 60,
    outboxMaxAttempts: 5,
    outboxReviewSeconds: 5 * 60,
    outboxPollMilliseconds: 1000,
    passwordMinLength: 15,
    passwordMaxLength: 1024,
    loginLimit: 8,
    sensitiveLimit: 5,
    limitWindowSeconds: 15 * 60,
  },
  newsletter: {
    collection: "newsletters",
    legacyCollections: ["newsletterSubscriptions", "newsletterPendingSubscriptions", "newsletterOutbox", "newsletterRateLimits"],
    legacyDatabasePrefix: "wct_2026_",
    pendingMilliseconds: 30 * 24 * 60 * 60 * 1000,
    unsubscribedYears: 3,
    outboxMilliseconds: 48 * 60 * 60 * 1000,
    resendWaitMilliseconds: 24 * 60 * 60 * 1000,
    statusNoticeWaitMilliseconds: 30 * 24 * 60 * 60 * 1000,
    newsletterDatabaseOperationTimeoutMilliseconds: 5000,
    workerPollMilliseconds: 1000,
    contactWaitMilliseconds: 1500,
    contactIpWaitMilliseconds: 8000,
    requestBodyLimit: "8kb",
    ipWindowMilliseconds: 15 * 60 * 1000,
    ipWindowLimit: 5,
    ipDailyLimit: 10,
    globalHourlyLimit: 20,
    globalDailyLimit: 50,
    localMinuteLimit: 10,
    decisionMinuteLimit: 30,
    decisionGlobalMinuteLimit: 100,
    localBucketLimit: 10_000,
    localGlobalMinuteLimit: 100,
    tokenMaxLength: 256,
  },
  blog: {
    collection: "articles",
    cleanupCollection: "articleImageCleanup",
    pageSize: 9,
    textColors: [
      { value: "#174c38", bg: "Тъмнозелено", en: "Dark green" },
      { value: "#174a87", bg: "Синьо", en: "Blue" },
      { value: "#8f2938", bg: "Червено", en: "Red" },
      { value: "#654081", bg: "Лилаво", en: "Purple" },
      { value: "#82511b", bg: "Кафяво", en: "Brown" },
    ],
    globalTextColors: [
      { value: "var(--color-ink)", bg: "Мастилено", en: "Ink" },
      { value: "var(--color-deep)", bg: "Тъмно", en: "Deep" },
      { value: "var(--brand-dark-green)", bg: "Бранд тъмнозелено", en: "Brand dark green" },
      { value: "var(--color-deep-green-on-light)", bg: "Тъмнозелено върху светло", en: "Deep green on light" },
      { value: "var(--color-green)", bg: "Зелено", en: "Green" },
      { value: "var(--brand-green)", bg: "Бранд зелено", en: "Brand green" },
      { value: "var(--brand-orange)", bg: "Бранд оранжево", en: "Brand orange" },
      { value: "var(--color-lime)", bg: "Лайм", en: "Lime" },
      { value: "var(--color-orange-deep)", bg: "Тъмнооранжево", en: "Deep orange" },
    ],
    highlightColors: [
      { value: "var(--brand-green)", bg: "Бранд зелено", en: "Brand green" },
      { value: "var(--brand-orange)", bg: "Бранд оранжево", en: "Brand orange" },
      { value: "var(--color-lime)", bg: "Лайм", en: "Lime" },
      { value: "var(--color-background-warm)", bg: "Топъл фон", en: "Warm background" },
    ],
    bucketEnv: "BLOG_GCS_BUCKET",
    imagePrefix: "blog",
    imageRoute: "/images",
    imageRateLimit: 120,
    imageRateWindowMilliseconds: 60 * 1000,
    imageRateBucketLimit: 10_000,
    imageConcurrentLimit: 128,
    imageConcurrentIpLimit: 32,
    imageDeadlineMilliseconds: 20 * 1000,
    imageTransferMaxMilliseconds: 5 * 60 * 1000,
    imageCacheControl: "private, max-age=86400",
    get lifecycleWritesEnabled() { return process.env.BLOG_IMAGE_LIFECYCLE_WRITES === "true"; },
    get orphanCleanupEnabled() { return process.env.BLOG_IMAGE_ORPHAN_CLEANUP === "true"; },
    imageUploadDeadlineMilliseconds: 5 * 60 * 1000,
    imageUploadRequestTimeoutMilliseconds: 60 * 1000,
    imageDeleteGraceMilliseconds: 7 * 60 * 1000,
    imageCleanupRetryMilliseconds: 5 * 60 * 1000,
    imageCleanupClaimMilliseconds: 2 * 60 * 1000,
    imageCleanupBatchMilliseconds: 20 * 1000,
    imageCleanupMaxAttempts: 10,
    imageCleanupBackoffCap: 12,
    imageCleanupBatchSize: 20,
    imageCleanupPageSize: 100,
    imageAuditPageSize: 500,
    imageOrphanCheckMilliseconds: 60 * 60 * 1000,
    storageRetryTotalTimeoutSeconds: 15,
    storageCheckMilliseconds: 5 * 60 * 1000,
    storageCheckTimeoutMilliseconds: 30 * 1000,
    legacyImagePrefix: "https://filedn.com/lL84jfUjkOJ5JauGvrOlJsV/webcreativeteam/blogimages/",
    maxFileBytes: 8 * 1024 * 1024,
    maxTotalBytes: 20 * 1024 * 1024,
    maxFields: 10,
    get maxRequestBytes() { return this.maxTotalBytes + 1024 * 1024; },
    uploadReceiveMilliseconds: 240_000,
    uploadIdleMilliseconds: 30_000,
    uploadDrainMilliseconds: 2_000,
    uploadDrainBytes: 1024 * 1024,
    maxPixels: 24_000_000,
    maxImages: 20,
    maxHtmlBytes: 200 * 1024,
    maxWords: 2000,
  },
} as const;

export function blogHexColor(value: string): string | null {
  const match = /^(?:#([0-9a-f]{6})|rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\))$/i.exec(value.trim());
  if (!match) return null;
  if ([match[2], match[3], match[4]].some((part) => part !== undefined && Number(part) > 255)) return null;
  return match[1] ? `#${match[1].toLowerCase()}` : `#${[match[2], match[3], match[4]].map((part) => Number(part).toString(16).padStart(2, "0")).join("")}`;
}

export function blogTextColor(value: string): string | null {
  const candidate = value.trim();
  if (appConfig.blog.globalTextColors.some((color) => color.value === candidate)) return candidate;
  const hex = blogHexColor(candidate);
  return hex && appConfig.blog.textColors.some((color) => color.value === hex) ? hex : null;
}

export function blogHighlightColor(value: string): string | null {
  const candidate = value.trim();
  return appConfig.blog.highlightColors.some((color) => color.value === candidate) ? candidate : null;
}

export function blogLinkUrl(value: string): string | null {
  const url = value.trim();
  if (!url || /[\p{Cc}\p{Cf}]/u.test(url)) return null;
  if (url.startsWith("/")) {
    if (url.startsWith("//") || /[\s\\]/u.test(url) || /%(?![0-9a-f]{2})/iu.test(url)) return null;
    const path = url.split(/[?#]/u, 1)[0];
    try {
      const decoded = decodeURIComponent(url);
      const decodedPath = decodeURIComponent(path);
      if (/[\p{Cc}\p{Cf}\\]/u.test(decoded) || /%2f/iu.test(path) || decodedPath.split("/").some((segment) => segment === "." || segment === "..")) return null;
    } catch { return null; }
    return url;
  }
  if (!/^(?:https?:\/\/|mailto:)/i.test(url)) return null;
  try {
    const parsed = new URL(url);
    if ((parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname && !parsed.username && !parsed.password) return parsed.href;
    if (parsed.protocol === "mailto:" && /^[^@/?#]+@[^@/?#]+\.[^@/?#]+$/u.test(parsed.pathname)) return parsed.href;
  } catch { /* invalid URL */ }
  return null;
}

export type CookieChoice = "all" | "rejected" | "necessary";

export function cookieValue(header: string | undefined, name: string): string | null {
  const entry = header?.split(";").map((part) => part.trim()).find((part) => part.startsWith(`${name}=`));
  return entry ? entry.slice(name.length + 1) : null;
}

export function parseCookieChoice(header: string | undefined): CookieChoice | null {
  const value = cookieValue(header, appConfig.cookieChoice.name);
  const prefix = `${appConfig.cookieChoice.version}.`;
  if (!value?.startsWith(prefix)) return null;
  const choice = value.slice(prefix.length);
  return choice === "all" || choice === "rejected" || choice === "necessary" ? choice : null;
}

export function localizedPath(path: string, locale: Locale): string {
  return path === appConfig.paths.root ? `${path}${locale}` : `${path}/${locale}`;
}

export function localOrigin(host: string, port: number | string): string {
  return `http://${host}:${port}`;
}

export const testOrigin = localOrigin(appConfig.testHost, appConfig.testPort);

export function siteOrigin(env: { SITE_URL?: string; PORT?: string } = { SITE_URL: process.env.SITE_URL, PORT: process.env.PORT }): URL {
  const url = new URL(env.SITE_URL ?? localOrigin(appConfig.localHost, env.PORT ?? appConfig.defaultPort));
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.pathname !== appConfig.paths.root || url.search || url.hash) {
    throw new Error("SITE_URL must be an HTTP(S) origin without credentials, path, query or hash");
  }
  return url;
}
