export interface ProductPhoto {
  version: string;
  byteSize: number;
  width: number;
  height: number;
}

export abstract class ProductPhotoRepository {
  abstract findVersion(productId: string): Promise<string | null>;
  abstract replace(
    productId: string,
    photo: ProductPhoto | null,
  ): Promise<string | null>;
  abstract isReferenced(version: string): Promise<boolean>;
}
