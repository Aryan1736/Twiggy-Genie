import type { PrismaClient, Profile } from './generated/prisma/client.ts';
import { cityPoints, defaultDemoAddress, type ProfileInput, type ProfilePatch } from '../shared/http.ts';
import { withUserWrite } from './commerce/user-transaction.ts';
import { unauthenticated } from './errors.ts';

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

export function signupProfileData(input: ProfileInput) {
  return profileData({
    ...input,
    address: input.address ?? defaultDemoAddress(input.city)
  });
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
  return withUserWrite(db, userId, async tx => {
    const current = await tx.profile.findUnique({
      where: { user_id: userId },
      select: { city: true, address: true }
    });
    if (!current) throw unauthenticated();
    const city = patch.city ?? current.city;
    const addressChanged = patch.address !== undefined && patch.address !== current.address;
    const locationChanged = city !== current.city || addressChanged;
    const coordinates = patch.coordinates ?? cityPoints[city];
    const updateLocation = patch.coordinates !== undefined || locationChanged;
    return tx.profile.update({ where: { user_id: userId }, data: {
      city, diet: patch.diet, allergens: patch.allergens, budget: patch.budget, address: patch.address,
      revision: { increment: 1 },
      ...(updateLocation ? {
        ...coordinates, coordinate_source: patch.coordinates ? 'provided' : 'city_default'
      } : {})
    } });
  });
}
