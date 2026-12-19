export {};

declare global {
  interface DetectedBarcode {
    rawValue?: string;
    boundingBox?: {
      x: number;
      y: number;
      width: number;
      height: number;
    };
  }

  interface BarcodeDetectorInstance {
    detect(source: ImageBitmapSource): Promise<DetectedBarcode[]>;
  }

  interface BarcodeDetectorConstructor {
    new (options?: { formats?: string[] }): BarcodeDetectorInstance;
    getSupportedFormats?: () => Promise<string[]>;
  }

  interface Window {
    BarcodeDetector?: BarcodeDetectorConstructor;
  }

  interface Navigator {
    standalone?: boolean;
    userAgentData?: {
      platform?: string;
      mobile?: boolean;
    };
  }
}
