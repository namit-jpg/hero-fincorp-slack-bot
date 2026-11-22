// Minimal Slack Web API client over fetch (works in the Convex runtime).

export class SlackApiError extends Error {
  constructor(
    public method: string,
    public code: string,
    public detail?: unknown,
  ) {
    super(`Slack ${method} failed: ${code}`);
  }
}

export type SlackResponse = { ok: boolean; error?: string; [k: string]: any };

export class Slack {
  constructor(
    private token: string,
    private teamId?: string,
    private onPost?: (channel: string, ts: string) => Promise<unknown>,
  ) {}

  async call(method: string, body: Record<string, unknown> = {}, opts: { form?: boolean; teamScoped?: boolean } = {}) {
    const payload: Record<string, unknown> = { ...body };
    // Org-wide (Enterprise Grid) installs need team_id on workspace-scoped calls.
    if (opts.teamScoped && this.teamId && payload.team_id === undefined) payload.team_id = this.teamId;

    for (let attempt = 0; attempt < 3; attempt++) {
      let res: Response;
      if (opts.form) {
        const params = new URLSearchParams();
        for (const [k, v] of Object.entries(payload)) if (v !== undefined) params.set(k, String(v));
        res = await fetch(`https://slack.com/api/${method}`, {
          method: "POST",
          headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/x-www-form-urlencoded" },
          body: params.toString(),
        });
      } else {
        res = await fetch(`https://slack.com/api/${method}`, {
          method: "POST",
          headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json; charset=utf-8" },
          body: JSON.stringify(payload),
        });
      }
      if (res.status === 429) {
        const wait = Number(res.headers.get("retry-after") ?? "1");
        await new Promise((r) => setTimeout(r, Math.min(wait, 5) * 1000));
        continue;
      }
      const data = (await res.json()) as SlackResponse;
      if (!data.ok) throw new SlackApiError(method, data.error ?? `http_${res.status}`, data);
      // auth.test exposes granted scopes only as a header.
      if (method === "auth.test") data.scopes = res.headers.get("x-oauth-scopes") ?? "";
      return data;
    }
    throw new SlackApiError(method, "rate_limited");
  }

  async postMessage(channel: string, text: string, blocks?: unknown[], extra: Record<string, unknown> = {}) {
    const res = await this.call("chat.postMessage", { channel, text, blocks, unfurl_links: false, unfurl_media: false, ...extra });
    if (this.onPost) await this.onPost(res.channel, res.ts).catch(() => {});
    return res;
  }
  update(channel: string, ts: string, text: string, blocks?: unknown[]) {
    return this.call("chat.update", { channel, ts, text, blocks });
  }
  postEphemeral(channel: string, user: string, text: string, blocks?: unknown[]) {
    return this.call("chat.postEphemeral", { channel, user, text, blocks });
  }
  openView(triggerId: string, view: unknown) {
    return this.call("views.open", { trigger_id: triggerId, view });
  }
  updateView(viewId: string, view: unknown, hash?: string) {
    return this.call("views.update", { view_id: viewId, view, hash });
  }
  publishHome(userId: string, view: unknown) {
    return this.call("views.publish", { user_id: userId, view });
  }
  userInfo(user: string) {
    return this.call("users.info", { user }, { form: true });
  }
  lookupByEmail(email: string) {
    return this.call("users.lookupByEmail", { email }, { form: true });
  }
  fileInfo(file: string) {
    return this.call("files.info", { file }, { form: true });
  }
  async download(url: string, maxBytes: number): Promise<ArrayBuffer> {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${this.token}` } });
    if (!res.ok) throw new SlackApiError("file.download", `http_${res.status}`);
    const buf = await res.arrayBuffer();
    if (buf.byteLength > maxBytes) throw new SlackApiError("file.download", "file_too_large");
    return buf;
  }
}

/** Escape user-supplied text for mrkdwn. */
export function esc(text: string | undefined | null): string {
  return (text ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
