export const collectionRouteEvent = 'aeterna:collection-route';

export interface MultipartQuoteSummary {
  originals: number;
  parts: number;
  manifests: number;
  transactions: number;
}

export interface MultipartApprovalProgress {
  originals: number;
  parentJobId?: string;
  parts: number;
  manifests: number;
  confirmedParts: number;
  confirmedManifests: number;
  heldComponents: number;
}

export interface SavedCollectionSummary {
  id: string;
  title: string;
  bytes: number;
  albumCount: number;
  itemCount: number;
  savedAt: string;
}

export interface SavedCollectionItem {
  id: string;
  album: string;
  title: string;
  caption: string | null;
  date: string | null;
  path: string;
  mimeType: string;
  size: number;
  mediaUrl: string | null;
  thumbnailUrl: string | null;
}

export interface SavedCollectionList {
  collections: SavedCollectionSummary[];
  total: number;
  offset: number;
  limit: number;
}

export interface SavedCollectionDetail {
  collection: SavedCollectionSummary;
  albums: {name: string; count: number}[];
  albumTotal: number;
  albumOffset: number;
  albumLimit: number;
  items: SavedCollectionItem[];
  total: number;
  offset: number;
  limit: number;
}
