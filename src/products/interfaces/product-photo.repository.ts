export interface ProductPhoto {
  version: string;
  byteSize: number;
  width: number;
  height: number;
}

export interface ProductPhotoFile extends ProductPhoto {
  sha256: string;
  data: Uint8Array<ArrayBuffer>;
}

export interface PendingPhoto {
  productId: string;
  revision: string;
  version: string | null;
  attempts: number;
}

export abstract class ProductPhotoRepository {
  abstract pending(): Promise<PendingPhoto[]>;
  abstract claim(job: PendingPhoto): Promise<boolean>;
  abstract finish(job: PendingPhoto, retryAt?: Date): Promise<void>;
  abstract productExists(productId: string): Promise<boolean>;
  abstract findData(productId: string): Promise<Buffer | null>;
  abstract findDataByVersion(version: string): Promise<Buffer | null>;
  abstract countWithoutData(): Promise<number>;
  abstract replace(
    productId: string,
    photo: ProductPhotoFile | null,
  ): Promise<void>;
}
