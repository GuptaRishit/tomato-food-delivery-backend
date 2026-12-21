import { env } from '../../config/env';

const EARTH_RADIUS_KM = 6371;

function toRadians(deg: number): number {
  return (deg * Math.PI) / 180;
}

export function haversineDistanceKm(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
): number {
  const dLat = toRadians(lat2 - lat1);
  const dLng = toRadians(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRadians(lat1)) *
      Math.cos(toRadians(lat2)) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}

export function isValidCoordinate(lat: number, lng: number): boolean {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
}

export interface EtaInput {
  orderStatus: string;
  restaurantLat: number;
  restaurantLng: number;
  customerLat: number;
  customerLng: number;
  riderLat?: number | null;
  riderLng?: number | null;
  prepMinutesRemaining?: number;
  speedKmh?: number;
  surgeMultiplier?: number;
}

export interface EtaResult {
  etaMinutes: number | null;
  riderToRestaurantKm: number | null;
  restaurantToCustomerKm: number;
  totalDistanceKm: number | null;
  speedKmh: number;
  basis: string;
}

export function calculateEta(input: EtaInput): EtaResult {
  const rawSpeed = input.speedKmh ?? env.AVERAGE_RIDER_SPEED_KMH;
  // Slightly reduce effective speed under surge/congestion conditions
  const trafficFactor = input.surgeMultiplier && input.surgeMultiplier > 1.2 ? 0.8 : 1.0;
  const effectiveSpeedKmh = Math.max(8, rawSpeed * trafficFactor);

  const restaurantToCustomerKm = round2(
    haversineDistanceKm(
      input.restaurantLat,
      input.restaurantLng,
      input.customerLat,
      input.customerLng,
    ),
  );

  if (input.orderStatus === 'DELIVERED') {
    return {
      etaMinutes: 0,
      riderToRestaurantKm: 0,
      restaurantToCustomerKm,
      totalDistanceKm: 0,
      speedKmh: effectiveSpeedKmh,
      basis: 'delivered',
    };
  }

  if (input.orderStatus === 'CANCELLED') {
    return {
      etaMinutes: null,
      riderToRestaurantKm: null,
      restaurantToCustomerKm,
      totalDistanceKm: null,
      speedKmh: effectiveSpeedKmh,
      basis: 'cancelled',
    };
  }

  const hasRiderLoc =
    input.riderLat !== null &&
    input.riderLat !== undefined &&
    input.riderLng !== null &&
    input.riderLng !== undefined &&
    isValidCoordinate(input.riderLat, input.riderLng);

  if (input.orderStatus === 'PICKED_UP') {
    const distToCustomer = hasRiderLoc
      ? round2(
          haversineDistanceKm(
            input.riderLat as number,
            input.riderLng as number,
            input.customerLat,
            input.customerLng,
          ),
        )
      : restaurantToCustomerKm;

    const etaMinutes = Math.max(1, Math.ceil((distToCustomer / effectiveSpeedKmh) * 60));
    return {
      etaMinutes,
      riderToRestaurantKm: 0,
      restaurantToCustomerKm: distToCustomer,
      totalDistanceKm: distToCustomer,
      speedKmh: effectiveSpeedKmh,
      basis: hasRiderLoc ? 'live_rider_to_customer' : 'restaurant_to_customer_fallback',
    };
  }

  const prepMinutes = Math.max(0, input.prepMinutesRemaining ?? 0);
  const deliveryLegMinutes = (restaurantToCustomerKm / effectiveSpeedKmh) * 60;

  if (hasRiderLoc) {
    const riderToRestaurantKm = round2(
      haversineDistanceKm(
        input.riderLat as number,
        input.riderLng as number,
        input.restaurantLat,
        input.restaurantLng,
      ),
    );
    const pickupLegMinutes = (riderToRestaurantKm / effectiveSpeedKmh) * 60;
    const waitAtRestaurant = Math.max(prepMinutes, pickupLegMinutes);
    const etaMinutes = Math.max(1, Math.ceil(waitAtRestaurant + deliveryLegMinutes));
    return {
      etaMinutes,
      riderToRestaurantKm,
      restaurantToCustomerKm,
      totalDistanceKm: round2(riderToRestaurantKm + restaurantToCustomerKm),
      speedKmh: effectiveSpeedKmh,
      basis: 'rider_to_restaurant_plus_delivery',
    };
  }

  // No rider location available yet: estimate from prep + restaurant->customer
  const etaMinutes = Math.max(1, Math.ceil(prepMinutes + deliveryLegMinutes + 4));
  return {
    etaMinutes,
    riderToRestaurantKm: null,
    restaurantToCustomerKm,
    totalDistanceKm: restaurantToCustomerKm,
    speedKmh: effectiveSpeedKmh,
    basis: 'prep_plus_delivery_no_rider',
  };
}

export function round2(value: number): number {
  return Math.round(value * 100) / 100;
}
