import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadBackground } from "../test/test-harness";

// The desktop app pushes the one-time code as of the fill. An older app pushed the authenticator
// KEY instead; filling that verbatim would type the seed into the page's one-time-code field: the
// wrong value, and the one secret a page must never see. So from a key the code is computed on
// this side, exactly as it is for a local fill.

const h = vi.hoisted(() => ({
	/** The handler the autofill side registers for a fill the app pushes. */
	onFill: null as null | ((fill: Record<string, unknown>) => void),
	/** The handler the autofill side registers for when the held desktop link comes up. */
	onLinkHeld: null as null | (() => void),
	held: false,
	reported: [] as string[],
}));

// Only this seam is under test. Reaching the handler through a real native port would re-test
// the link's routing, which desktop-link.test.ts already covers.
vi.mock("./desktop-link", () => ({
	onDesktopFillRequest: (handler: (fill: Record<string, unknown>) => void) => {
		h.onFill = handler;
	},
	onDesktopLinkHeld: (handler: () => void) => {
		h.onLinkHeld = handler;
	},
	linkIsHeld: () => h.held,
	reportActiveTab: async (hostname: string) => {
		h.reported.push(hostname);
	},
	openDesktopLink: async () => false,
	openSyncLink: async () => false,
	closeSyncLink: async () => {},
	openBlobLink: () => {},
	closeBlobLink: () => {},
	sendSyncFrame: async () => false,
	sendBlobFrame: async () => false,
	blobLinkUp: () => false,
	desktopSyncKey: async () => null,
	setEnrollFrameSink: () => {},
}));

beforeEach(() => {
	h.onFill = null;
	h.onLinkHeld = null;
	h.held = false;
	h.reported = [];
});

/** RFC 6238's SHA1 secret, whose 6-digit code at T=59s is a published vector. */
const SEED = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const CODE_AT_59S = "287082";

/** Push one fill from the app and return the payload the page was sent. */
async function fillFromApp(
	totpKey: string | null,
	totpCode?: string,
): Promise<Record<string, unknown> | undefined> {
	const bg = await loadBackground({ openTabs: [{ id: 11, url: "https://example.com/login" }] });
	expect(h.onFill).toBeTypeOf("function");
	// Pinned so the assertion is a fixed vector rather than whatever the clock says.
	const clock = vi.spyOn(Date, "now").mockReturnValue(59_000);
	h.onFill?.({ username: "octocat", password: "hunter2", totpKey, totpCode });
	await bg.flush();
	clock.mockRestore();
	const sent = bg.state.tabMessages.find((m) => m.message.type === "DESKTOP_FILL");
	return sent?.message.payload as Record<string, unknown> | undefined;
}

describe("a fill pushed by the desktop app", () => {
	it("fills the code the app sends", async () => {
		const payload = await fillFromApp(null, "123456");
		expect(payload).toEqual({ username: "octocat", password: "hunter2", totp: "123456" });
	});

	it("fills the live code for an older app's otpauth key, and never the key", async () => {
		const payload = await fillFromApp(
			`otpauth://totp/Example:octocat?secret=${SEED}&issuer=Example`,
		);
		expect(payload).toEqual({ username: "octocat", password: "hunter2", totp: CODE_AT_59S });
		expect(JSON.stringify(payload)).not.toContain(SEED);
	});

	it("fills the live code for a bare base32 seed", async () => {
		// The index carries whichever form the entry was saved with; both are keys, not codes.
		const payload = await fillFromApp(SEED);
		expect(payload?.totp).toBe(CODE_AT_59S);
	});

	it("drops a key it cannot parse rather than filling it", async () => {
		const payload = await fillFromApp("not a key!!");
		expect(payload?.totp).toBeUndefined();
		expect(JSON.stringify(payload)).not.toContain("not a key");
	});

	it("fills a login with no authenticator key at all", async () => {
		const payload = await fillFromApp(null);
		expect(payload).toEqual({ username: "octocat", password: "hunter2" });
	});
});

describe("reporting the active tab to the desktop app", () => {
	it("reports the active web tab once the desktop link connects", async () => {
		const bg = await loadBackground({ openTabs: [{ id: 11, url: "https://github.com/login" }] });
		expect(h.reported).toEqual([]);

		h.held = true;
		h.onLinkHeld?.();
		await bg.flush();

		expect(h.reported).toEqual(["github.com"]);
	});

	it("reports empty for non-web pages instead of extension ids or internal hosts", async () => {
		let currentTab = {
			id: 11,
			url: "moz-extension://70ad1e2b-d333-429a-8f83-9db8ed9a49c9/options.html",
		};
		const bg = await loadBackground({ openTabs: [currentTab] });
		bg.chrome.tabs.query = vi.fn(async () => [currentTab]);
		h.held = true;

		bg.fireTabActivated();
		await bg.flush();

		currentTab = { id: 12, url: "chrome://settings" };
		bg.fireTabActivated();
		await bg.flush();

		currentTab = { id: 13, url: "http://localhost:3000/login" };
		bg.fireTabActivated();
		await bg.flush();

		expect(h.reported).toEqual(["", "", "localhost"]);
	});

	it("updates when switching browser windows and ignores losing OS focus", async () => {
		const bg = await loadBackground({ openTabs: [{ id: 11, url: "https://example.com/sign-in" }] });
		h.held = true;

		// Opening the desktop panel shifts OS focus away from the browser; keep the last tab.
		bg.fireWindowFocusChanged(bg.chrome.windows.WINDOW_ID_NONE);
		await bg.flush();
		expect(h.reported).toEqual([]);

		bg.fireWindowFocusChanged(9);
		await bg.flush();
		expect(h.reported).toEqual(["example.com"]);
	});

	it("ignores URL changes on inactive background tabs", async () => {
		const bg = await loadBackground({ openTabs: [{ id: 11, url: "https://example.com" }] });
		h.held = true;

		bg.fireTabUpdated(12, { url: "https://other.example" }, { active: false });
		await bg.flush();
		expect(h.reported).toEqual([]);

		bg.fireTabUpdated(11, { url: "https://example.com/next" }, { active: true });
		await bg.flush();
		expect(h.reported).toEqual(["example.com"]);
	});
});
