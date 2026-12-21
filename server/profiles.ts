import type { PrismaClient, Profile } from './generated/prisma/client.ts';
import { cityPoints, type ProfileInput, type ProfilePatch } from '../shared/http.ts';

export function profileData(input: ProfileInput) {
  return {
    city: input.city,
    diet: input.diet,
    allergens: input.allergens,
    budget: input.budget ?? null,
    address: input.address ?? null,
    ...(input.coordinates ?? cityPoints[input.city]),
    coordinate_source: input.coordinates ? 'provided' as const : 'city_default' as const
  };
}

export function profileDto(profile: Profile) {
  return {
    city: profile.city, diet: profile.diet, allergens: profile.allergens,
    ...(profile.address === null ? {} : { address: profile.address }),
    ...(profile.budget === null ? {} : { budget: profile.budget }),
    coordinates: { lat: profile.lat, lng: profile.lng },
    coordinate_source: profile.coordinate_source
  };
}

export function updateProfile(db: PrismaClient, userId: string, patch: ProfilePatch) {
  return db.$transaction(async tx => {
    // The first update acquires the row lock and returns the latest location.
    const current = await tx.profile.update({
      where: { user_id: userId },
      data: { updated_at: new Date() },
      select: { city: true, address: true }
    });
    const city = patch.city ?? current.city;
    const addressChanged = patch.address !== undefined && patch.address !== current.address;
    const locationChanged = city !== current.city || addressChanged;
    const coordinates = patch.coordinates ?? cityPoints[city];
    const updateLocation = patch.coordinates !== undefined || locationChanged;
    return tx.profile.update({ where: { user_id: userId }, data: {
      city, diet: patch.diet, allergens: patch.allergens, budget: patch.budget, address: patch.address,
      ...(updateLocation ? {
        ...coordinates, coordinate_source: patch.coordinates ? 'provided' : 'city_default'
      } : {})
    } });
  });
}
