import type { IAPIs } from '../electron/preload';

declare global {
  interface Window {
    API: IAPIs;
  }
}
