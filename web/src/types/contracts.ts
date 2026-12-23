import type { z } from 'zod';
import type { ConversationList as ConversationListDto, conversationCreated } from '../../../shared/chat.ts';
import type { GenieEvent, genieMessage, toolInputSummary, toolResultSummary } from '../../../shared/genie.ts';
import type { McpOutput } from '../../../shared/mcp.ts';

export type {
  ChatFrame as ChatFrameDto,
  ChatTurn as ChatTurnDto,
  ConversationHistory as ConversationHistoryDto,
  ConversationList as ConversationListDto,
} from '../../../shared/chat.ts';
export type {
  GenieAction,
  GenieEvent,
  PreviewDisplay as PreviewDisplayDto,
  ShoppingConstraints as ShoppingConstraintsDto,
} from '../../../shared/genie.ts';
export type {
  ContextAttribution as ContextAttributionDto,
  ContextualPrompt as ContextualPromptDto,
  GenieContextResponse as GenieContextDto,
  MealPeriod,
  WeatherCondition,
  WeatherSummary as WeatherSummaryDto,
} from '../../../shared/context.ts';
export type { McpToolName } from '../../../shared/mcp.ts';

export const CATALOGUE_CITIES = [
  'Bengaluru',
  'Mumbai',
  'Delhi',
  'Hyderabad',
  'Pune',
  'Chennai',
] as const;
export type CatalogueCity = (typeof CATALOGUE_CITIES)[number];

export const DIET_OPTIONS = ['veg', 'jain', 'eggetarian', 'nonveg'] as const;
export type Diet = (typeof DIET_OPTIONS)[number];

export const KNOWN_ALLERGENS = [
  'peanut',
  'tree_nut',
  'shellfish',
  'egg',
  'dairy',
  'soy',
  'gluten',
] as const;
export type KnownAllergen = (typeof KNOWN_ALLERGENS)[number];

export interface CoordinatesDto {
  lat: number;
  lng: number;
}

export interface ProfileDto {
  city: CatalogueCity;
  diet: Diet;
  allergens: KnownAllergen[];
  budget?: number;
  address?: string;
  coordinates: CoordinatesDto;
  coordinate_source: 'provided' | 'city_default';
}

export interface ProfileInputDto {
  city: CatalogueCity;
  diet: Diet;
  allergens: KnownAllergen[];
  budget?: number;
  address?: string;
  coordinates?: CoordinatesDto;
}

export interface ProfilePatchDto {
  city?: CatalogueCity;
  diet?: Diet;
  allergens?: KnownAllergen[];
  budget?: number | null;
  address?: string | null;
  coordinates?: CoordinatesDto | null;
}

export interface MeResponseDto {
  id: string;
  kind: 'account' | 'evaluation';
  email?: string;
  profile: ProfileDto;
}

export type CartDto = McpOutput<'view_cart'> & { restaurant_name?: string };
export type DishDto = CartDto['items'][number]['dish'];
export type OrderDto = McpOutput<'track_order'>;
export type OrderStatus = OrderDto['status'];
export type ToolInputSummary = z.output<typeof toolInputSummary>;
export type ToolResultSummary = z.output<typeof toolResultSummary>;
export type DishSuggestionDto = Extract<GenieEvent, { type: 'suggestions' }>['dishes'][number];
export type GenieMessageRequestDto = z.input<typeof genieMessage>;
export type ConversationCreatedDto = z.output<typeof conversationCreated>;
export type ConversationSummaryDto = ConversationListDto['conversations'][number];
export type CheckoutPhase = ConversationSummaryDto['phase'];

export interface ApiErrorEnvelope {
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}

export type RestaurantSearchResponseDto = McpOutput<'search_restaurants'>;
export type RestaurantSearchItemDto = RestaurantSearchResponseDto['restaurants'][number];
export type RestaurantMenuResponseDto = McpOutput<'get_menu'>;

export interface DiscoveryFiltersDto {
  query?: string;
  cuisine?: string;
  max_price?: number;
  min_rating?: number;
  max_eta_minutes?: number;
  min_spice?: number;
  page?: number;
  limit?: number;
}
