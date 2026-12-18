import { appConfig, localizedPath, locales, type Locale } from "./config";

export { isLocale, locales } from "./config";
export type { Locale } from "./config";
export type Page = "home" | "about" | "blog" | "faq" | "contacts" | "privacy" | "cookies";
export const serviceSlugs = appConfig.contact.serviceSlugs;
export type ServiceSlug = (typeof serviceSlugs)[number];
export type SiteRoute = { page: Page; serviceSlug?: never } | { page: "service"; serviceSlug: ServiceSlug };

export function isServiceSlug(value: string): value is ServiceSlug {
  return (serviceSlugs as readonly string[]).includes(value);
}

export function serviceUrl(slug: ServiceSlug, locale: Locale): string {
  return `${appConfig.paths.services}/${slug}/${locale}`;
}
export function blogArticleUrl(slug: string, locale: Locale): string {
  return `${appConfig.paths.blog}/${slug}/${locale}`;
}
export function blogEditorReturnUrl(slug: string | null, hasEnglish: boolean, language: Locale, interfaceLocale: Locale): string {
  return slug ? blogArticleUrl(slug, language === "en" && hasEnglish ? "en" : "bg") : pageUrl("blog", interfaceLocale);
}
export function adminUrl(locale: Locale): string {
  return `${appConfig.paths.admin}${locale === "en" ? "/en" : ""}`;
}
export function loginUrl(locale: Locale): string {
  return `${appConfig.paths.users}${locale === "en" ? "/en" : ""}/login`;
}
export function blogAdminEditUrl(id: string, locale: Locale): string {
  return `${adminUrl(locale)}/articles?edit=${encodeURIComponent(id)}&lang=${locale}`;
}

export function portfolioUrl(locale: Locale): string {
  return localizedPath(appConfig.paths.portfolio, locale);
}

export function offersUrl(): string {
  return appConfig.paths.offers;
}

const serviceFeatureSectionIds: Partial<Record<ServiceSlug, readonly string[]>> = {
  "ai-automation": ["business-processes", "ai-assistants", "ai-integrations"],
  "seo-geo": ["seo-optimization", "technical-seo", "ai-search-geo"],
  "digital-marketing": ["marketing-strategy", "advertising-campaigns", "social-media"],
  branding: ["brand-strategy", "visual-identity", "brand-presence"],
  "web-solutions": ["web-development", "qa-testing", "web-maintenance"],
};

export function serviceFeatureSectionId(slug: ServiceSlug, index: number): string | undefined {
  const ids = serviceFeatureSectionIds[slug];
  if (!ids) return undefined;
  const id = ids[index];
  if (!id) throw new Error(`Missing section ID for ${slug} at index ${index}`);
  return id;
}

export function pageUrl(page: Page, locale: Locale): string {
  if (page === "privacy" || page === "cookies") return locale === "bg" ? appConfig.paths[page] : `${appConfig.paths[page]}/${locale}`;
  return localizedPath(page === "home" ? appConfig.paths.root : appConfig.paths[page], locale);
}

export function sectionUrl(section: string, locale: Locale, page: Page | "service"): string {
  return `${page === "home" ? "" : pageUrl("home", locale)}#${section}`;
}

export function localeSwitchUrl(route: SiteRoute, locale: Locale, hash = ""): string {
  if (route.page === "service") {
    return serviceUrl(route.serviceSlug, locale);
  }
  return `${pageUrl(route.page, locale)}${hash}`;
}

// Redirect old bookmarks first; Next then serves the existing admin page at the new URL.
export const loginRewrites = locales.map((locale) => ({
  source: loginUrl(locale), destination: `${adminUrl(locale)}/login`,
}));

export const canonicalRedirects = [
  ...locales.map((locale) => ({
    source: `${pageUrl("home", locale)}${appConfig.paths.about}`, destination: pageUrl("about", locale), permanent: true,
  })),
  ...loginRewrites.map(({ source, destination }) => ({ source: destination, destination: source, permanent: true })),
];
