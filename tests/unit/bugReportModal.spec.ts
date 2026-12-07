/**
 * @file tests/unit/bugReportModal.spec.ts
 * @description 問題回報前端壓縮工具 (bugReportImage.ts) 與彈窗元件 (BugReportModal.vue) 單元測試
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createApp, nextTick, type ComponentPublicInstance } from 'vue';
import BugReportModal from '@/components/BugReportModal.vue';
import {
  calculateTargetDimensions,
  compressBugReportImage,
  MAX_BUG_REPORT_IMAGE_BYTES,
  MAX_BUG_REPORT_IMAGE_EDGE,
} from '@/utils/bugReportImage';

const DRAFT_STORAGE_KEY = 'sanddollar_bug_report_draft';

/** 輔助函式：等待微任務與 Vue 更新完成 */
async function flushPromises(ticks = 4) {
  for (let i = 0; i < ticks; i += 1) {
    await nextTick();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

/** 建立標準測試環境之模擬瀏覽器圖片／Canvas／ObjectURL 工具 */
function installMockImagePipeline(options?: {
  srcWidth?: number;
  srcHeight?: number;
  failLoad?: boolean;
  toBlobImpl?: (
    canvas: HTMLCanvasElement,
    mimeType: string,
    quality?: number
  ) => Blob | null;
}) {
  const srcWidth = options?.srcWidth ?? 3200;
  const srcHeight = options?.srcHeight ?? 1800;
  const createdCanvasSizes: Array<{ width: number; height: number }> = [];
  const toBlobCalls: Array<{ mimeType: string; quality?: number; width: number; height: number }> = [];
  let urlCounter = 0;
  const createdUrls: string[] = [];
  const revokedUrls: string[] = [];

  const createObjectURLSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
    urlCounter += 1;
    const url = `blob:mock-image-${urlCounter}`;
    createdUrls.push(url);
    return url;
  });

  const revokeObjectURLSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url: string) => {
    revokedUrls.push(url);
  });

  class MockImage {
    width = srcWidth;
    height = srcHeight;
    naturalWidth = srcWidth;
    naturalHeight = srcHeight;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    private _src = '';

    get src() {
      return this._src;
    }

    set src(val: string) {
      this._src = val;
      queueMicrotask(() => {
        if (options?.failLoad) {
          this.onerror?.();
        } else {
          this.onload?.();
        }
      });
    }
  }

  vi.stubGlobal('Image', MockImage as unknown as typeof Image);

  const originalCreateElement = document.createElement.bind(document);
  const createElementSpy = vi
    .spyOn(document, 'createElement')
    .mockImplementation(((tagName: string, elOptions?: ElementCreationOptions) => {
      const el = originalCreateElement(tagName, elOptions);
      if (tagName.toLowerCase() === 'canvas') {
        const canvas = el as HTMLCanvasElement;
        Object.defineProperty(canvas, 'getContext', {
          configurable: true,
          value: vi.fn().mockReturnValue({
            fillStyle: '#ffffff',
            fillRect: vi.fn(),
            drawImage: vi.fn(() => {
              createdCanvasSizes.push({ width: canvas.width, height: canvas.height });
            }),
          }),
        });
        Object.defineProperty(canvas, 'toBlob', {
          configurable: true,
          value: (callback: BlobCallback, type?: string, quality?: number) => {
            const mime = type || 'image/png';
            toBlobCalls.push({
              mimeType: mime,
              quality,
              width: canvas.width,
              height: canvas.height,
            });
            if (options?.toBlobImpl) {
              callback(options.toBlobImpl(canvas, mime, quality));
              return;
            }
            callback(new Blob([new Uint8Array(1024)], { type: mime }));
          },
        });
      }
      return el;
    }) as typeof document.createElement);

  return {
    createdCanvasSizes,
    toBlobCalls,
    createdUrls,
    revokedUrls,
    createObjectURLSpy,
    revokeObjectURLSpy,
    restore: () => {
      createElementSpy.mockRestore();
      createObjectURLSpy.mockRestore();
      revokeObjectURLSpy.mockRestore();
    },
  };
}

/** 掛載 BugReportModal 元件 */
function mountBugReportModal(isOpen = true) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const closeHandler = vi.fn();

  const app = createApp(BugReportModal, {
    isOpen,
    onClose: closeHandler,
  });
  const vm = app.mount(container) as ComponentPublicInstance;

  return {
    app,
    vm,
    container,
    closeHandler,
    cleanup: () => {
      app.unmount();
      container.remove();
    },
  };
}

/** 指派檔案至 input[type="file"] 並觸發 change 事件 */
async function selectFilesOnInput(input: HTMLInputElement, files: File[]) {
  const mockFileList = Object.assign([...files], {
    item: (index: number) => files[index] ?? null,
  }) as unknown as FileList;

  Object.defineProperty(input, 'files', {
    value: mockFileList,
    configurable: true,
  });
  input.dispatchEvent(new Event('change'));
  await flushPromises(6);
}

describe('bugReportImage 工具與 BugReportModal 元件測試', () => {
  const originalOnLineDescriptor = Object.getOwnPropertyDescriptor(Navigator.prototype, 'onLine');

  beforeEach(() => {
    window.sessionStorage.clear();
  });

  afterEach(() => {
    window.sessionStorage.clear();
    delete (navigator as unknown as { onLine?: unknown }).onLine;
    if (originalOnLineDescriptor) {
      Object.defineProperty(Navigator.prototype, 'onLine', originalOnLineDescriptor);
    } else {
      Object.defineProperty(navigator, 'onLine', {
        value: true,
        configurable: true,
      });
    }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe('1. bugReportImage 前端壓縮工具', () => {
    it('calculateTargetDimensions 應保持未超限圖片原尺寸並等比縮小超限長邊', () => {
      expect(calculateTargetDimensions(1200, 900)).toEqual({ width: 1200, height: 900 });
      expect(calculateTargetDimensions(3200, 1600)).toEqual({
        width: MAX_BUG_REPORT_IMAGE_EDGE,
        height: 800,
      });
      expect(calculateTargetDimensions(1000, 3200)).toEqual({
        width: 500,
        height: MAX_BUG_REPORT_IMAGE_EDGE,
      });
    });

    it('compressBugReportImage 應拒絕不支援的格式與空檔案', async () => {
      const svgFile = new File(['<svg></svg>'], 'bad.svg', { type: 'image/svg+xml' });
      await expect(compressBugReportImage(svgFile)).rejects.toThrow(/JPEG|PNG|WebP/);

      const emptyFile = new File([], 'empty.png', { type: 'image/png' });
      await expect(compressBugReportImage(emptyFile)).rejects.toThrow(/空/);
    });

    it('compressBugReportImage 應縮放並優先輸出為 WebP，且釋放暫存 Object URL', async () => {
      const pipeline = installMockImagePipeline({ srcWidth: 3200, srcHeight: 1600 });
      const rawFile = new File([new Uint8Array(500)], 'ScreenShot.PNG', { type: 'image/png' });

      const result = await compressBugReportImage(rawFile);
      expect(result.type).toBe('image/webp');
      expect(result.name).toBe('ScreenShot.webp');
      expect(pipeline.createdCanvasSizes).toEqual([{ width: 1600, height: 800 }]);
      expect(pipeline.revokedUrls).toEqual(pipeline.createdUrls);
    });

    it('當不支援 WebP 編碼且高畫質超限時應自動降級為 JPEG 與低品質，必要時再縮至 1200px', async () => {
      installMockImagePipeline({
        srcWidth: 3000,
        srcHeight: 2000,
        toBlobImpl: (canvas, mimeType, quality) => {
          // 模擬瀏覽器不支援 WebP（靜默回傳 PNG）
          if (mimeType === 'image/webp') {
            return new Blob([new Uint8Array(1000)], { type: 'image/png' });
          }
          // 模擬 1600px JPEG 皆超過 2 MB；縮小至 1200px 且 quality <= 0.58 才低於 2 MB
          if (canvas.width > 1200 || (quality ?? 1) > 0.6) {
            return new Blob([new Uint8Array(MAX_BUG_REPORT_IMAGE_BYTES + 100)], {
              type: 'image/jpeg',
            });
          }
          return new Blob([new Uint8Array(40_000)], { type: 'image/jpeg' });
        },
      });

      const rawFile = new File([new Uint8Array(1000)], 'photo.jpeg', { type: 'image/jpeg' });
      const result = await compressBugReportImage(rawFile);

      expect(result.type).toBe('image/jpeg');
      expect(result.name).toBe('photo.jpg');
      expect(result.size).toBe(40_000);
    });

    it('若連 1200px 最低品質仍超過 2MB 上限應拋出錯誤', async () => {
      installMockImagePipeline({
        srcWidth: 2400,
        srcHeight: 1200,
        toBlobImpl: (_canvas, mimeType) =>
          new Blob([new Uint8Array(MAX_BUG_REPORT_IMAGE_BYTES + 1024)], { type: mimeType }),
      });

      const rawFile = new File([new Uint8Array(1000)], 'giant.png', { type: 'image/png' });
      await expect(compressBugReportImage(rawFile)).rejects.toThrow(/2 MB/);
    });
  });

  describe('2. BugReportModal 選圖前授權預檢與附圖送出流程', () => {
    it('選圖前點擊新增截圖遇 401/opaqueredirect 授權過期時，絕不開選檔並應暫存文字與 pendingImageUpload', async () => {
      const mounted = mountBugReportModal(true);
      await flushPromises();

      const titleInput = mounted.container.querySelector('#bug-report-title-input') as HTMLInputElement;
      const descInput = mounted.container.querySelector('#bug-report-description-input') as HTMLTextAreaElement;
      const fileInput = mounted.container.querySelector('[data-testid="bug-report-image-input"]') as HTMLInputElement;
      const addBtn = mounted.container.querySelector('[data-testid="bug-report-add-image-btn"]') as HTMLButtonElement;

      titleInput.value = '新增支出無法儲存';
      titleInput.dispatchEvent(new Event('input'));
      descInput.value = '點擊儲存按鈕沒有反應';
      descInput.dispatchEvent(new Event('input'));

      const clickSpy = vi.spyOn(fileInput, 'click');
      const fetchSpy = vi.fn().mockResolvedValue(new Response(null, { status: 401 }));
      vi.stubGlobal('fetch', fetchSpy);

      addBtn.click();
      await flushPromises();

      expect(fetchSpy).toHaveBeenCalledWith(
        '/api/auth?check=1',
        expect.objectContaining({ method: 'GET', credentials: 'same-origin', redirect: 'manual' })
      );
      expect(clickSpy).not.toHaveBeenCalled();

      // 驗證草稿保存含 pendingImageUpload: true
      const rawDraft = window.sessionStorage.getItem(DRAFT_STORAGE_KEY);
      expect(rawDraft).not.toBeNull();
      expect(JSON.parse(rawDraft!)).toMatchObject({
        title: '新增支出無法儲存',
        description: '點擊儲存按鈕沒有反應',
        pendingImageUpload: true,
      });

      // 驗證顯示授權過期橫幅與重新認證按鈕
      const banner = mounted.container.querySelector('[data-testid="bug-report-error-banner"]');
      const reauthBtn = mounted.container.querySelector('[data-testid="bug-report-reauth-btn"]');
      expect(banner?.textContent).toContain('授權已過期');
      expect(reauthBtn).not.toBeNull();

      mounted.cleanup();
    });

    it('認證導回重新開啟彈窗時應還原草稿文字並顯示重新選圖提示', async () => {
      window.sessionStorage.setItem(
        DRAFT_STORAGE_KEY,
        JSON.stringify({
          category: 'ui',
          title: '版面錯位',
          description: '下方按鈕被遮擋',
          includeDiagnostics: false,
          pendingImageUpload: true,
        })
      );

      const mounted = mountBugReportModal(true);
      await flushPromises();

      const titleInput = mounted.container.querySelector('#bug-report-title-input') as HTMLInputElement;
      const descInput = mounted.container.querySelector('#bug-report-description-input') as HTMLTextAreaElement;
      const diagCheckbox = mounted.container.querySelector('#bug-report-include-diagnostics') as HTMLInputElement;
      const hint = mounted.container.querySelector('[data-testid="bug-report-image-restored-hint"]');

      expect(titleInput.value).toBe('版面錯位');
      expect(descInput.value).toBe('下方按鈕被遮擋');
      expect(diagCheckbox.checked).toBe(false);
      expect(hint).not.toBeNull();

      mounted.cleanup();
    });

    it('Access 驗證通過應開啟選檔；60 秒內再點不重打 API，超過 60 秒再點則重新驗證', async () => {
      let currentNow = 1_700_000_000_000;
      vi.spyOn(Date, 'now').mockImplementation(() => currentNow);

      const fetchSpy = vi.fn(async () =>
        new Response(JSON.stringify({ authenticated: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );
      vi.stubGlobal('fetch', fetchSpy);

      const mounted = mountBugReportModal(true);
      await flushPromises();

      const fileInput = mounted.container.querySelector('[data-testid="bug-report-image-input"]') as HTMLInputElement;
      const addBtn = mounted.container.querySelector('[data-testid="bug-report-add-image-btn"]') as HTMLButtonElement;
      const clickSpy = vi.spyOn(fileInput, 'click').mockImplementation(() => {});

      // 第 1 次點擊：打 /api/auth?check=1 後開啟選檔
      addBtn.click();
      await flushPromises();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(clickSpy).toHaveBeenCalledTimes(1);

      // 30 秒後（60 秒內）第 2 次點擊：同步直接開啟選檔，不重打 API
      currentNow += 30_000;
      addBtn.click();
      await flushPromises();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(clickSpy).toHaveBeenCalledTimes(2);

      // 再過 35 秒（總計 65 秒 > 60 秒）第 3 次點擊：必須重新驗證 Access
      currentNow += 35_000;
      addBtn.click();
      await flushPromises();
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(clickSpy).toHaveBeenCalledTimes(3);

      mounted.cleanup();
    });

    it('離線時點擊新增截圖應顯示離線提示，且不發送請求也不觸發選檔', async () => {
      Object.defineProperty(navigator, 'onLine', {
        value: false,
        configurable: true,
      });

      const fetchSpy = vi.fn();
      vi.stubGlobal('fetch', fetchSpy);

      const mounted = mountBugReportModal(true);
      await flushPromises();

      const fileInput = mounted.container.querySelector('[data-testid="bug-report-image-input"]') as HTMLInputElement;
      const addBtn = mounted.container.querySelector('[data-testid="bug-report-add-image-btn"]') as HTMLButtonElement;
      const clickSpy = vi.spyOn(fileInput, 'click');

      addBtn.click();
      await flushPromises();

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(clickSpy).not.toHaveBeenCalled();
      const imageErr = mounted.container.querySelector('[data-testid="bug-report-image-error"]');
      expect(imageErr?.textContent).toContain('離線');

      mounted.cleanup();
    });

    it('選取圖片後應顯示縮圖預覽、可單張移除並釋放 ObjectURL，且最多僅保留 3 張', async () => {
      const pipeline = installMockImagePipeline({ srcWidth: 800, srcHeight: 600 });
      const mounted = mountBugReportModal(true);
      await flushPromises();

      const fileInput = mounted.container.querySelector('[data-testid="bug-report-image-input"]') as HTMLInputElement;
      const addBtn = mounted.container.querySelector('[data-testid="bug-report-add-image-btn"]') as HTMLButtonElement;

      // 先選 1 張圖片
      const f1 = new File([new Uint8Array(200)], 'shot1.png', { type: 'image/png' });
      await selectFilesOnInput(fileInput, [f1]);

      expect(mounted.container.querySelector('[data-testid="bug-report-image-count"]')?.textContent?.trim()).toBe('1/3');
      expect(mounted.container.querySelectorAll('[data-testid="bug-report-image-item"]')).toHaveLength(1);

      // 移除該圖片並驗證釋放預覽 URL
      const previewUrlCountBeforeRemove = pipeline.revokedUrls.length;
      const removeBtn = mounted.container.querySelector('[data-testid="bug-report-remove-image-btn"]') as HTMLButtonElement;
      removeBtn.click();
      await flushPromises();

      expect(mounted.container.querySelector('[data-testid="bug-report-image-count"]')?.textContent?.trim()).toBe('0/3');
      expect(mounted.container.querySelectorAll('[data-testid="bug-report-image-item"]')).toHaveLength(0);
      expect(pipeline.revokedUrls.length).toBeGreaterThan(previewUrlCountBeforeRemove);

      // 一次選入 4 張應截斷為 3 張、顯示超限提醒並停用新增按鈕
      const batch = [1, 2, 3, 4].map(
        (n) => new File([new Uint8Array(200)], `batch-${n}.jpg`, { type: 'image/jpeg' })
      );
      await selectFilesOnInput(fileInput, batch);

      expect(mounted.container.querySelector('[data-testid="bug-report-image-count"]')?.textContent?.trim()).toBe('3/3');
      expect(mounted.container.querySelectorAll('[data-testid="bug-report-image-item"]')).toHaveLength(3);
      expect(addBtn.disabled).toBe(true);
      expect(mounted.container.querySelector('[data-testid="bug-report-image-error"]')?.textContent).toContain('3 張');

      mounted.cleanup();
    });

    it('送出表單（無圖與有圖）皆應以 FormData 呼叫 /api/report-bug（不手寫 Content-Type），成功後清除草稿與附圖', async () => {
      installMockImagePipeline({ srcWidth: 800, srcHeight: 600 });

      const capturedRequests: Array<{ url: string; init?: RequestInit }> = [];
      const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        capturedRequests.push({ url, init });
        return new Response(JSON.stringify({ issueNumber: 321 }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        });
      });
      vi.stubGlobal('fetch', fetchSpy);

      // 情境 A：純文字 FormData 送出
      const textOnlyModal = mountBugReportModal(true);
      await flushPromises();

      (textOnlyModal.container.querySelector('#bug-report-title-input') as HTMLInputElement).value = '純文字問題';
      textOnlyModal.container.querySelector('#bug-report-title-input')!.dispatchEvent(new Event('input'));
      (textOnlyModal.container.querySelector('#bug-report-description-input') as HTMLTextAreaElement).value = '未附圖也可正常送出';
      textOnlyModal.container.querySelector('#bug-report-description-input')!.dispatchEvent(new Event('input'));

      textOnlyModal.container.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
      await flushPromises();

      expect(capturedRequests).toHaveLength(1);
      expect(capturedRequests[0].url).toBe('/api/report-bug');
      expect(capturedRequests[0].init?.headers).toBeUndefined();
      expect(capturedRequests[0].init?.body).toBeInstanceOf(FormData);
      const textForm = capturedRequests[0].init?.body as FormData;
      expect(textForm.get('title')).toBe('純文字問題');
      expect(textForm.getAll('images')).toHaveLength(0);
      expect(textOnlyModal.container.querySelector('[data-testid="bug-report-issue-number"]')?.textContent).toContain('#321');
      textOnlyModal.cleanup();

      // 情境 B：含附圖 FormData 送出
      window.sessionStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify({ title: '舊草稿', description: '內容', category: 'bug', includeDiagnostics: true }));
      const withImgModal = mountBugReportModal(true);
      await flushPromises();

      const fileInput = withImgModal.container.querySelector('[data-testid="bug-report-image-input"]') as HTMLInputElement;
      await selectFilesOnInput(fileInput, [
        new File([new Uint8Array(200)], 'evidence.png', { type: 'image/png' }),
      ]);

      withImgModal.container.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
      await flushPromises();

      expect(capturedRequests).toHaveLength(2);
      const imgForm = capturedRequests[1].init?.body as FormData;
      const uploadedFiles = imgForm.getAll('images');
      expect(uploadedFiles).toHaveLength(1);
      expect(uploadedFiles[0]).toBeInstanceOf(File);
      expect(window.sessionStorage.getItem(DRAFT_STORAGE_KEY)).toBeNull();
      expect(withImgModal.container.querySelector('[data-testid="bug-report-issue-number"]')?.textContent).toContain('#321');
      withImgModal.cleanup();
    });

    it('含附圖送出遭遇 401 授權過期時應暫存草稿含 pendingImageUpload 並提示重新認證後重選附圖', async () => {
      installMockImagePipeline({ srcWidth: 800, srcHeight: 600 });
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(new Response(null, { status: 401 }))
      );

      const mounted = mountBugReportModal(true);
      await flushPromises();

      const titleInput = mounted.container.querySelector('#bug-report-title-input') as HTMLInputElement;
      const descInput = mounted.container.querySelector('#bug-report-description-input') as HTMLTextAreaElement;
      const fileInput = mounted.container.querySelector('[data-testid="bug-report-image-input"]') as HTMLInputElement;

      titleInput.value = '送出時過期測試';
      titleInput.dispatchEvent(new Event('input'));
      descInput.value = '附圖送出當下 Access 恰好失效';
      descInput.dispatchEvent(new Event('input'));

      await selectFilesOnInput(fileInput, [
        new File([new Uint8Array(200)], 'shot.png', { type: 'image/png' }),
      ]);

      mounted.container.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
      await flushPromises();

      const rawDraft = window.sessionStorage.getItem(DRAFT_STORAGE_KEY);
      expect(rawDraft).not.toBeNull();
      expect(JSON.parse(rawDraft!)).toMatchObject({
        title: '送出時過期測試',
        pendingImageUpload: true,
      });

      const banner = mounted.container.querySelector('[data-testid="bug-report-error-banner"]');
      expect(banner?.textContent).toContain('重新選擇附圖');
      expect(mounted.container.querySelector('[data-testid="bug-report-reauth-btn"]')).not.toBeNull();

      mounted.cleanup();
    });
  });
});
