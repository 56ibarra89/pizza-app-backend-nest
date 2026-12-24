export interface ProductPhoto {
  version: string;
  byteSize: number;
  width: number;
  height: number;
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
  abstract findVersion(productId: string): Promise<string | null>;
  abstract replace(
    productId: string,
    photo: ProductPhoto | null,
  ): Promise<string | null>;
  abstract isReferenced(version: string): Promise<boolean>;
}
