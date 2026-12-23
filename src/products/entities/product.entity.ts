export type ProductSize = string;

export interface ProductPriceEntity {
  size: ProductSize;
  price: number;
}

export interface ExtraIngredientEntity {
  id?: string;
  name: string;
  isActive?: boolean;
  sortOrder?: number;
  prices: ProductPriceEntity[];
}

export interface ComboGroupOptionEntity {
  id?: string;
  itemProductId: string;
  itemProductName?: string;
  size?: string;
  extraPrice: number;
}

export interface ComboGroupEntity {
  id?: string;
  name: string;
  requiredCount: number;
  options: ComboGroupOptionEntity[];
}

export interface ProductEntity {
  id: string;
  categoryId: string;
  kitchenId?: string;
  requiresPreparation?: boolean;
  name: string;
  description?: string;
  photoVersion?: string;
  isActive: boolean;
  hasMultipleSizes: boolean;
  isCombo?: boolean;
  comboPrice?: number;
  prices: ProductPriceEntity[];
  extras?: ExtraIngredientEntity[];
  comboGroups?: ComboGroupEntity[];
}
