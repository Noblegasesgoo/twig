/** Invitation secrets travel only in a fragment over TLS, with a loopback exception for testing. */
export function inviteOrigin(value: string | undefined): string {
  if (value && /^https?:\/\/[^/?#@\\\s]+\/?$/i.test(value) && URL.canParse(value)) {
    const url = new URL(value);
    if (url.protocol === "https:" || ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
      return url.origin;
    }
  }
  throw new Error("请用 --public-url 或 TWIG_TEAM_PUBLIC_URL 指定成员可访问的 HTTPS 源地址");
}
