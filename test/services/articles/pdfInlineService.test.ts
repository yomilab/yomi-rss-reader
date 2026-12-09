import { describe, expect, it, vi } from "vitest";
import {
  dataUrlToBytes,
  loadPdfBytes,
} from "@/services/articles/pdfInlineService";
import { abortRequest, fetchPdfDataUrl } from "@/lib/tauriClient/feeds";

vi.mock("@/lib/tauriClient/feeds", () => ({
  fetchPdfDataUrl: vi.fn(),
  abortRequest: vi.fn().mockResolvedValue(undefined),
}));

describe("pdfInlineService", () => {
  it("decodes a PDF data URL into bytes", () => {
    const bytes = dataUrlToBytes("data:application/pdf;base64,JVBERi0xLjQK");
    expect(bytes.length).toBeGreaterThan(0);
    expect(String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3])).toBe("%PDF");
  });

  it("rejects invalid data URLs", () => {
    expect(() => dataUrlToBytes("not-a-data-url")).toThrow("Invalid data URL");
  });

  it("cancels the native request by ID and drops a late response without decoding", async () => {
    let complete!: (result: Awaited<ReturnType<typeof fetchPdfDataUrl>>) => void;
    vi.mocked(fetchPdfDataUrl).mockReturnValueOnce(new Promise((resolve) => { complete = resolve; }));
    const decoder = vi.spyOn(window, "atob");
    const controller = new AbortController();
    const result = loadPdfBytes("https://example.com/report.pdf", controller.signal);
    const request = vi.mocked(fetchPdfDataUrl).mock.calls.at(-1)![0];
    expect(request.requestId).toEqual(expect.any(String));
    controller.abort();

    await expect(result).resolves.toEqual({ aborted: true });
    expect(abortRequest).toHaveBeenCalledExactlyOnceWith({ requestId: request.requestId });
    complete({ dataUrl: "data:application/pdf;base64,JVBERi0xLjQK", contentType: "application/pdf" });
    await Promise.resolve();
    expect(decoder).not.toHaveBeenCalled();
    decoder.mockRestore();
  });

  it("never starts IPC for an already aborted load", async () => {
    vi.mocked(fetchPdfDataUrl).mockClear();
    await expect(loadPdfBytes("https://example.com/report.pdf", AbortSignal.abort())).resolves.toEqual({ aborted: true });
    expect(fetchPdfDataUrl).not.toHaveBeenCalled();
  });
});
