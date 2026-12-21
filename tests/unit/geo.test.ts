import {
  calculateEta,
  haversineDistanceKm,
  isValidCoordinate,
} from '../../src/common/utils/geo';

describe('Geospatial & ETA Utilities', () => {
  it('validates latitude and longitude boundaries', () => {
    expect(isValidCoordinate(28.6139, 77.209)).toBe(true);
    expect(isValidCoordinate(-90, -180)).toBe(true);
    expect(isValidCoordinate(90, 180)).toBe(true);
    expect(isValidCoordinate(90.01, 77)).toBe(false);
    expect(isValidCoordinate(28, 180.01)).toBe(false);
    expect(isValidCoordinate(NaN, 77)).toBe(false);
  });

  it('calculates haversine distance accurately for Delhi coordinates', () => {
    // Connaught Place to India Gate ~2.5-3.2 km
    const dist = haversineDistanceKm(28.6315, 77.2167, 28.6129, 77.2295);
    expect(dist).toBeGreaterThan(2.0);
    expect(dist).toBeLessThan(3.5);
  });

  it('computes ETA using rider->restaurant and restaurant->customer legs', () => {
    const eta = calculateEta({
      orderStatus: 'READY',
      restaurantLat: 28.6139,
      restaurantLng: 77.209,
      customerLat: 28.6339,
      customerLng: 77.229,
      riderLat: 28.6039,
      riderLng: 77.199,
      speedKmh: 25,
    });

    expect(eta.etaMinutes).toBeGreaterThan(0);
    expect(eta.riderToRestaurantKm).toBeGreaterThan(0);
    expect(eta.restaurantToCustomerKm).toBeGreaterThan(0);
    expect(eta.basis).toBe('rider_to_restaurant_plus_delivery');
  });

  it('computes ETA directly from live rider to customer when PICKED_UP', () => {
    const eta = calculateEta({
      orderStatus: 'PICKED_UP',
      restaurantLat: 28.6139,
      restaurantLng: 77.209,
      customerLat: 28.6239,
      customerLng: 77.219,
      riderLat: 28.6209,
      riderLng: 77.216,
      speedKmh: 25,
    });

    expect(eta.riderToRestaurantKm).toBe(0);
    expect(eta.etaMinutes).toBeGreaterThanOrEqual(1);
    expect(eta.basis).toBe('live_rider_to_customer');
  });

  it('returns 0 ETA for DELIVERED and null ETA for CANCELLED', () => {
    expect(
      calculateEta({
        orderStatus: 'DELIVERED',
        restaurantLat: 28.6,
        restaurantLng: 77.2,
        customerLat: 28.61,
        customerLng: 77.21,
      }).etaMinutes,
    ).toBe(0);

    expect(
      calculateEta({
        orderStatus: 'CANCELLED',
        restaurantLat: 28.6,
        restaurantLng: 77.2,
        customerLat: 28.61,
        customerLng: 77.21,
      }).etaMinutes,
    ).toBeNull();
  });
});
