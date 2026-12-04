/**
 * Login Page — HTML rendering for the unified OAuth login UI.
 *
 * This is the framework's **generic** default login page renderer.
 * Applications with product-specific branding should provide a custom
 * {@link LoginPageRenderer} via {@link CreateOAuthProviderOptions.renderLoginPage}.
 *
 * @module server/auth/login
 */

import { escapeHtml, stripTrailingSlashes } from "../../utils/string-helpers.js";

// ============================================================================
// Public Types
// ============================================================================

/** Minimal provider descriptor needed to render the selection page. */
export interface SelectableProvider {
  readonly name: string;
  readonly displayName: string;
}

/** One credential login method offered on the login page (e.g. password, API key). */
export interface LoginMethodDescriptor {
  /** Method identifier — post it back as the `method` form field. */
  readonly id: string;
  /** Label of the method (tab / section title). */
  readonly displayName: string;
  /** Label of the identifier field, posted as `username`. */
  readonly identifierLabel: string;
  /** Label of the secret field, posted as `password`. */
  readonly secretLabel: string;
}

/**
 * Context of a pending sign-in, passed to the login page renderer: what the page's forms
 * post back, who is asking, and the credential methods on offer.
 *
 * Every form on the page posts `redirect_uri`, `state` and `code_challenge` back unchanged —
 * they identify the pending authorization request:
 *
 * - a **credential form** posts to `/authorize/local` with the credentials as `username` /
 *   `password` and, when more than one method is offered, the chosen method's id as `method`;
 * - a **provider button** is a form posting to `/authorize/upstream` with the provider's
 *   `name` as `provider`. It has to be a POST from this page: that the person pressed it
 *   here, having seen who is asking, is their consent to sign in for that client.
 *
 * Both paths sit below the server's base path when it has one (`/app/client/authorize/local`):
 * take them from the path of the `/authorize` URL the page was requested with.
 */
export interface LocalLoginForm {
  /** Label for the form section (the active method's display name). */
  readonly displayName: string;
  /** Client redirect URI from the authorize request. */
  readonly redirectUri: string;
  /** Client state from the authorize request. */
  readonly state: string;
  /** PKCE code challenge from the authorize request. */
  readonly codeChallenge: string;
  /**
   * All credential methods on offer, in configuration order — empty when people sign in
   * through providers only, in which case no credential form is to be rendered. A POST
   * without `method` selects the first one.
   */
  readonly methods?: readonly LoginMethodDescriptor[] | undefined;
  /**
   * Id of the method to show first — the one just submitted when re-rendering after an error.
   * Absent when the page is shown again after a failed provider sign-in: the error passed
   * along then belongs to none of the credential methods.
   */
  readonly activeMethod?: string | undefined;
  /** Name the requesting OAuth client registered with, when it gave one. Untrusted — escape it. */
  readonly clientName?: string | undefined;
  /** Host the user is sent back to after signing in (from the client's redirect URI). */
  readonly redirectHost?: string | undefined;
  /**
   * For a client that identifies itself by URL (a Client ID Metadata Document): the host
   * that URL is on. Show it — the name above is whatever the document at that host says, so
   * the host is what vouches for it.
   */
  readonly clientIdHost?: string | undefined;
  /**
   * Set together with {@link clientIdHost} when the sign-in returns to an address on the
   * person's own device (a loopback redirect URI). Nobody can check that the application
   * listening there is the client the document describes — any program on the device can
   * start a sign-in under that name. Show a warning.
   */
  readonly localRedirect?: boolean | undefined;
}

/**
 * Interface for custom login page renderers.
 *
 * Implement this and pass it as `renderLoginPage` to `createOAuthProvider` to replace
 * the framework's generic login page with a branded, application-specific one.
 *
 * @example
 * ```typescript
 * const myLoginPage: LoginPageRenderer = {
 *   renderSelectionPage(originalUrl, providers, localForm, error) {
 *     return `<!DOCTYPE html>...`;
 *   },
 *   renderSuccessRedirectPage(redirectUrl) {
 *     return `<!DOCTYPE html>...`;
 *   },
 * };
 *
 * await createOAuthProvider(providers, { serverUrl, renderLoginPage: myLoginPage });
 * ```
 */
export interface LoginPageRenderer {
  /**
   * Render the provider/credential selection page shown at `GET /authorize`.
   *
   * @param originalUrl - The `/authorize` URL the page was requested with. The server keeps it
   *   with the pending request, nothing has to be posted back; its path, which includes the
   *   server's base path, is where the forms post to (`<path>/local`, `<path>/upstream`).
   * @param providers - Providers to offer (may be empty when only credential login is enabled)
   * @param localForm - The pending sign-in: form fields, requesting client, credential methods
   * @param error - Optional error message (wrong credentials, failed provider sign-in, etc.)
   */
  renderSelectionPage(
    originalUrl: string,
    providers: readonly SelectableProvider[],
    localForm?: LocalLoginForm,
    error?: string,
  ): string;

  /**
   * Render the confirmation page shown after a successful local login.
   * Should auto-redirect to `redirectUrl` (meta-refresh recommended; no inline JS needed).
   *
   * @param redirectUrl - MCP client's redirect_uri with code + state params
   */
  renderSuccessRedirectPage(redirectUrl: string): string;

  /**
   * Render the page that takes the person's browser on to the provider they picked. It is
   * the answer to the form a provider button posts, and has to navigate by itself (meta
   * refresh, with a link as fallback).
   *
   * An HTTP redirect cannot do this: the login page's Content-Security-Policy
   * (`form-action 'self'`) makes browsers block a form submission that is redirected to
   * another origin — the button would simply do nothing.
   *
   * Optional — the framework's built-in page is used when a renderer does not provide one.
   *
   * @param redirectUrl - The provider's authorization URL, complete with all parameters
   * @param provider - The provider the person picked
   */
  renderProviderRedirectPage?(redirectUrl: string, provider: SelectableProvider): string;
}

// ============================================================================
// Default implementation (generic, no product branding, no external assets)
// ============================================================================

/** The page around a browser's redirect: a `<meta http-equiv="refresh">` and a link in case it does not fire. */
function renderRedirectPage(
  redirectUrl: string,
  page: { readonly refreshSeconds: number; readonly title: string; readonly css?: string; readonly body: string },
): string {
  const safeUrl = escapeHtml(redirectUrl);
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="refresh" content="${page.refreshSeconds}; url=${safeUrl}">
  <title>${page.title}</title>
  <style>
    ${BASE_CSS}
    .card { text-align: center; }
    .back { font-size: 0.8125rem; color: var(--accent); text-decoration: none; }
    .back:hover { text-decoration: underline; }
    ${page.css ?? ""}
  </style>
</head>
<body>
  <div class="card">
    ${page.body}
    <a href="${safeUrl}" class="back">Continue if not redirected automatically</a>
  </div>
</body>
</html>`;
}

/**
 * Renders a brief "Signed in" confirmation page that auto-redirects to
 * `redirectUrl` after one second.
 */
export function renderSuccessRedirectPage(redirectUrl: string): string {
  return renderRedirectPage(redirectUrl, {
    refreshSeconds: 1,
    title: "Signed in",
    css: `.check {
      width: 52px; height: 52px; border-radius: 50%;
      background: var(--accent-subtle); color: var(--accent);
      display: flex; align-items: center; justify-content: center;
      margin: 0 auto 1.25rem;
    }`,
    body: `<div class="check">
      <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor"
           stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <polyline points="20 6 9 17 4 12"/>
      </svg>
    </div>
    <h1>Signed in</h1>
    <p>Returning you to the application&hellip;</p>`,
  });
}

/**
 * Renders the page that sends the browser on to an upstream provider
 * (see {@link LoginPageRenderer.renderProviderRedirectPage}).
 */
export function renderProviderRedirectPage(redirectUrl: string, provider: SelectableProvider): string {
  const name = escapeHtml(provider.displayName);
  return renderRedirectPage(redirectUrl, {
    refreshSeconds: 0,
    title: `Continuing to ${name}`,
    body: `<h1>Continuing to ${name}&hellip;</h1>
    <p>You will sign in there and come back here.</p>`,
  });
}

/**
 * Renders the unified login page with OAuth provider buttons and/or a local login form.
 */
export function renderSelectionPage(
  originalUrl: string,
  providers: readonly SelectableProvider[],
  localForm?: LocalLoginForm,
  error?: string,
): string {
  // An empty method list means: providers only, no credential form.
  const hasLocal = localForm !== undefined && localForm.methods?.length !== 0;
  // A provider button posts the pending request back, so it needs that context to exist.
  const offered = localForm ? providers : [];
  const authorizePath = escapeHtml(stripTrailingSlashes(originalUrl.split("?")[0] ?? "") || "/authorize");
  const hasProviders = offered.length > 0;

  const providerButtons = offered
    .map(
      (prov) => `<form method="POST" action="${authorizePath}/upstream">
        ${localForm ? pendingRequestFields(localForm) : ""}
        <input type="hidden" name="provider" value="${escapeHtml(prov.name)}">
        <button type="submit" class="provider-btn">
          <span class="provider-icon">${providerIconSvg(prov.name)}</span>
          <span>Continue with ${escapeHtml(prov.displayName)}</span>
        </button>
      </form>`,
    )
    .join("\n");

  const errorBanner = error
    ? `<div class="error" role="alert">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
             stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/>
          <line x1="12" y1="16" x2="12.01" y2="16"/>
        </svg>
        ${escapeHtml(error)}
      </div>`
    : "";

  const divider = hasLocal && hasProviders ? `<div class="divider"><span>or</span></div>` : "";

  const localFormHtml = localForm && hasLocal ? renderCredentialForms(localForm, authorizePath) : "";

  const clientNotice = localForm?.redirectHost ? renderClientNotice(localForm) : "";

  const subtitle =
    hasProviders && !hasLocal
      ? "Choose a provider to continue"
      : hasProviders && hasLocal
        ? "Sign in with your account or a provider"
        : "Sign in with your credentials";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Sign in</title>
  <style>
    ${BASE_CSS}
    h1 { font-size: 1.25rem; font-weight: 600; margin-bottom: 0.25rem; color: var(--text); }
    .subtitle { font-size: 0.875rem; color: var(--muted); margin-bottom: 1.5rem; }
    .provider-btn {
      display: flex; align-items: center; gap: 12px; width: 100%;
      padding: 10px 16px; margin-bottom: 10px;
      border: 1px solid var(--border); border-radius: 8px;
      background: var(--card); font-size: 0.9375rem; font-weight: 500;
      color: var(--text); text-decoration: none; font-family: inherit; cursor: pointer;
      transition: background 0.15s, border-color 0.15s, box-shadow 0.15s;
    }
    .provider-btn:hover {
      background: var(--hover); border-color: var(--accent);
      box-shadow: 0 0 0 3px var(--accent-ring);
    }
    form:last-of-type > .provider-btn { margin-bottom: 0; }
    .provider-icon { display: flex; align-items: center; flex-shrink: 0; color: var(--text); }
    .divider {
      display: flex; align-items: center; color: var(--muted);
      font-size: 0.8125rem; margin: 1.25rem 0;
    }
    .divider::before, .divider::after { content: ""; flex: 1; border-bottom: 1px solid var(--border); }
    .divider span { padding: 0 12px; }
    .field { margin-bottom: 0.75rem; }
    .input {
      width: 100%; padding: 10px 14px; border: 1.5px solid var(--border);
      border-radius: 7px; font-size: 0.9375rem; font-family: inherit;
      background: var(--input-bg); color: var(--text);
      transition: border-color 0.15s, box-shadow 0.15s;
    }
    .input::placeholder { color: var(--muted); opacity: 0.8; }
    .input:focus { outline: none; border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-ring); }
    .submit-btn {
      width: 100%; padding: 10px 16px; border: none; border-radius: 7px;
      background: var(--accent); color: #fff; font-size: 0.9375rem; font-weight: 600;
      cursor: pointer; margin-top: 0.25rem;
      transition: background 0.15s;
    }
    .submit-btn:hover { background: var(--accent-hover); }
    .error {
      display: flex; align-items: flex-start; gap: 0.5rem;
      background: var(--error-bg); border: 1px solid var(--error-border); color: var(--error-text);
      border-radius: 7px; padding: 0.625rem 0.875rem; font-size: 0.875rem;
      margin-bottom: 1rem; line-height: 1.4;
    }
    .error svg { flex-shrink: 0; margin-top: 1px; }
    .sr-only {
      position: absolute; width: 1px; height: 1px; padding: 0;
      margin: -1px; overflow: hidden; clip: rect(0,0,0,0); border: 0;
    }
    .client { font-size: 0.8125rem; color: var(--muted); margin-top: 1.25rem; line-height: 1.5; }
    .client strong { color: var(--text); font-weight: 600; }
    .client code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: var(--text); }
    .client-warning {
      font-size: 0.8125rem; line-height: 1.5; margin-top: 0.75rem; padding: 0.5rem 0.75rem;
      border: 1px solid var(--warn-border); border-radius: 7px; background: var(--warn-bg); color: var(--warn-text);
    }
    .method-radio { position: absolute; opacity: 0; pointer-events: none; }
    .method-tabs { display: flex; gap: 4px; margin-bottom: 1rem; border-bottom: 1px solid var(--border); }
    .method-tabs label {
      padding: 8px 12px; font-size: 0.875rem; font-weight: 500; color: var(--muted);
      cursor: pointer; border-bottom: 2px solid transparent; margin-bottom: -1px;
    }
    .method-panel { display: none; }
    ${methodTabCss(localForm?.methods?.length ?? 0)}
  </style>
</head>
<body>
  <div class="card">
    <h1>Sign in</h1>
    <p class="subtitle">${escapeHtml(subtitle)}</p>
    ${errorBanner}
    ${providerButtons}
    ${divider}
    ${localFormHtml}
    ${clientNotice}
  </div>
</body>
</html>`;
}

// ============================================================================
// Internal: Who is asking
// ============================================================================

/**
 * What a person should know before signing in for a client that identifies itself by URL
 * and has the sign-in returned to their own device — see {@link LocalLoginForm.localRedirect}.
 */
export const LOCAL_REDIRECT_WARNING =
  "This sign-in returns to an application on this device, and it cannot be verified that the application " +
  "is the one named above. Continue only if you started this sign-in yourself.";

/**
 * Names the client the person is signing in for: its name, where its identity comes from
 * (for clients that identify themselves by URL), and where the sign-in returns to.
 */
function renderClientNotice(form: LocalLoginForm): string {
  const name = `<strong>${escapeHtml(form.clientName ?? "an MCP client")}</strong>`;
  const identity = form.clientIdHost ? ` (identified by <code>${escapeHtml(form.clientIdHost)}</code>)` : "";
  const warning = form.localRedirect
    ? `<p class="client-warning" role="note">${escapeHtml(LOCAL_REDIRECT_WARNING)}</p>`
    : "";
  return `<p class="client">Signing in to ${name}${identity},
        which returns to <code>${escapeHtml(form.redirectHost ?? "")}</code></p>${warning}`;
}

// ============================================================================
// Internal: Credential forms (one per login method, switched without JavaScript)
// ============================================================================

/** The hidden fields every form on the page posts back: they identify the pending request. */
function pendingRequestFields(form: LocalLoginForm): string {
  return `<input type="hidden" name="redirect_uri"  value="${escapeHtml(form.redirectUri)}">
        <input type="hidden" name="state"          value="${escapeHtml(form.state)}">
        <input type="hidden" name="code_challenge" value="${escapeHtml(form.codeChallenge)}">`;
}

/** One credential form: the pending request's fields plus the two credential inputs. */
function renderCredentialForm(
  form: LocalLoginForm,
  method: LoginMethodDescriptor | undefined,
  index: number,
  authorizePath: string,
): string {
  const identifierLabel = method?.identifierLabel ?? "Username";
  const secretLabel = method?.secretLabel ?? "Password";
  // Password managers should only offer to fill / save an actual account password.
  const isPassword = method === undefined || method.id === "password";
  return `<form method="POST" action="${authorizePath}/local" novalidate>
        ${pendingRequestFields(form)}
        ${method ? `<input type="hidden" name="method" value="${escapeHtml(method.id)}">` : ""}
        <div class="field">
          <label class="sr-only" for="username-${index}">${escapeHtml(identifierLabel)}</label>
          <input id="username-${index}" type="text" name="username" class="input"
                 placeholder="${escapeHtml(identifierLabel)}" autocomplete="${isPassword ? "username" : "off"}"
                 autocapitalize="off" spellcheck="false" required>
        </div>
        <div class="field">
          <label class="sr-only" for="password-${index}">${escapeHtml(secretLabel)}</label>
          <input id="password-${index}" type="password" name="password" class="input"
                 placeholder="${escapeHtml(secretLabel)}" autocomplete="${isPassword ? "current-password" : "off"}"
                 required>
        </div>
        <button type="submit" class="submit-btn">Sign in</button>
      </form>`;
}

/**
 * Renders the credential form(s). A single method is a plain form; several are tabs driven
 * by radio inputs and sibling selectors, so the page needs no script (the default CSP
 * forbids inline JavaScript).
 */
function renderCredentialForms(form: LocalLoginForm, authorizePath: string): string {
  const methods = form.methods ?? [];
  if (methods.length <= 1) return renderCredentialForm(form, methods[0], 0, authorizePath);

  const activeIndex = Math.max(
    0,
    methods.findIndex((method) => method.id === form.activeMethod),
  );
  const radios = methods
    .map(
      (_, i) =>
        `<input type="radio" name="login-method" id="login-method-${i}" class="method-radio"${i === activeIndex ? " checked" : ""}>`,
    )
    .join("\n");
  const tabs = methods
    .map((method, i) => `<label for="login-method-${i}">${escapeHtml(method.displayName)}</label>`)
    .join("\n");
  const panels = methods
    .map(
      (method, i) =>
        `<div class="method-panel method-panel-${i}">${renderCredentialForm(form, method, i, authorizePath)}</div>`,
    )
    .join("\n");

  return `${radios}
      <div class="method-tabs">${tabs}</div>
      ${panels}`;
}

/** Per-method rules that show the checked tab's panel and highlight its label. */
function methodTabCss(methodCount: number): string {
  if (methodCount <= 1) return "";
  const rules: string[] = [];
  for (let i = 0; i < methodCount; i++) {
    rules.push(
      `#login-method-${i}:checked ~ .method-panel-${i} { display: block; }`,
      `#login-method-${i}:checked ~ .method-tabs label[for="login-method-${i}"] { color: var(--text); border-bottom-color: var(--accent); }`,
      `#login-method-${i}:focus-visible ~ .method-tabs label[for="login-method-${i}"] { box-shadow: 0 0 0 3px var(--accent-ring); }`,
    );
  }
  return rules.join("\n    ");
}

/**
 * The framework's default {@link LoginPageRenderer} — generic, no product branding,
 * no external assets. Used by `createOAuthProvider` when no custom renderer is provided.
 */
export const defaultLoginPage: Required<LoginPageRenderer> = {
  renderSelectionPage,
  renderSuccessRedirectPage,
  renderProviderRedirectPage,
};

// ============================================================================
// Internal: CSS — neutral light/dark theme (no CDN, no external assets)
// ============================================================================

const BASE_CSS = `
  :root {
    --bg:           #f7f8fa;
    --card:         #ffffff;
    --border:       #d0d5de;
    --text:         #111827;
    --muted:        #6b7280;
    --hover:        #f3f4f6;
    --input-bg:     #ffffff;
    --accent:       #2563eb;
    --accent-hover: #1d4ed8;
    --accent-subtle:#eff6ff;
    --accent-ring:  rgba(37,99,235,0.18);
    --error-bg:     #fef2f2;
    --error-border: #fecaca;
    --error-text:   #991b1b;
    --warn-bg:      #fffbeb;
    --warn-border:  #fde68a;
    --warn-text:    #92400e;
    --shadow:       0 4px 20px rgba(0,0,0,0.08), 0 1px 3px rgba(0,0,0,0.06);
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg:           #0f1117;
      --card:         #1a1d27;
      --border:       #2d3148;
      --text:         #e8eaf0;
      --muted:        #8890a8;
      --hover:        #21253a;
      --input-bg:     #141620;
      --accent:       #60a5fa;
      --accent-hover: #93c5fd;
      --accent-subtle:rgba(96,165,250,0.14);
      --accent-ring:  rgba(96,165,250,0.22);
      --error-bg:     #2c1010;
      --error-border: #5a2020;
      --error-text:   #f4a0a0;
      --warn-bg:      #2a2008;
      --warn-border:  #5c4a12;
      --warn-text:    #f2d48a;
      --shadow:       0 4px 20px rgba(0,0,0,0.50), 0 1px 3px rgba(0,0,0,0.30);
    }
  }
  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", sans-serif;
    background: var(--bg);
    display: flex; align-items: center; justify-content: center;
    min-height: 100vh; color: var(--text);
    -webkit-font-smoothing: antialiased;
  }
  .card {
    background: var(--card); border-radius: 12px; box-shadow: var(--shadow);
    border: 1px solid var(--border); padding: 36px 32px;
    width: 100%; max-width: 368px;
  }
`;

// ============================================================================
// Internal: Provider icons
// ============================================================================

function providerIconSvg(name: string): string {
  const type = name.startsWith("oidc:") ? "oidc" : name;
  switch (type) {
    case "google":
      return `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
        <path d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z" fill="#4285F4"/>
        <path d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" fill="#34A853"/>
        <path d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l3.66-2.84z" fill="#FBBC05"/>
        <path d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" fill="#EA4335"/>
      </svg>`;
    case "github":
      return `<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
        <path fill-rule="evenodd" clip-rule="evenodd" d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.531 1.032 1.531 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0112 6.844c.85.004 1.705.115 2.504.337 1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.019 10.019 0 0022 12.017C22 6.484 17.522 2 12 2z"/>
      </svg>`;
    default:
      return `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor"
           stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"
           xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
        <circle cx="12" cy="12" r="10"/>
        <path d="M12 8v4l2.5 2.5"/>
      </svg>`;
  }
}
