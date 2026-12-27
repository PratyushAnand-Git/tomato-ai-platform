export interface MockOrder {
  orderId: string;
  customerName: string;
  restaurant: string;
  items: string[];
  totalInr: number;
  status: 'delivered' | 'cancelled' | 'in_transit';
  deliveredMinutesLate: number;
  priorRefundClaims: number;
  paymentMethod: 'UPI' | 'CARD' | 'TOMATO_WALLET';
  deliveredAt: string;
  refundIssuedInr: number;
  escalated: boolean;
}

export function createMockOrdersDb(): Map<string, MockOrder> {
  const now = Date.now();
  const orders: MockOrder[] = [
    {
      orderId: 'ORD-1001',
      customerName: 'Aarav Sharma',
      restaurant: 'Spice Garden Biryani',
      items: ['Hyderabadi Chicken Biryani', 'Raita', 'Gulab Jamun'],
      totalInr: 480,
      status: 'delivered',
      deliveredMinutesLate: 35,
      priorRefundClaims: 0,
      paymentMethod: 'UPI',
      deliveredAt: new Date(now - 2 * 3600_000).toISOString(),
      refundIssuedInr: 0,
      escalated: false,
    },
    {
      orderId: 'ORD-1002',
      customerName: 'Priya Nair',
      restaurant: 'Madras Cafe Express',
      items: ['Masala Dosa', 'Filter Coffee', 'Idli Vada Combo'],
      totalInr: 320,
      status: 'delivered',
      deliveredMinutesLate: 10,
      priorRefundClaims: 0,
      paymentMethod: 'TOMATO_WALLET',
      deliveredAt: new Date(now - 1 * 3600_000).toISOString(),
      refundIssuedInr: 0,
      escalated: false,
    },
    {
      orderId: 'ORD-1003',
      customerName: 'Rohan Mehta',
      restaurant: 'Royal Feast Catering',
      items: ['Family Party Platter x4', 'Butter Naan x12', 'Paneer Tikka'],
      totalInr: 2450,
      status: 'delivered',
      deliveredMinutesLate: 50,
      priorRefundClaims: 3,
      paymentMethod: 'CARD',
      deliveredAt: new Date(now - 3 * 3600_000).toISOString(),
      refundIssuedInr: 0,
      escalated: false,
    },
    {
      orderId: 'ORD-1004',
      customerName: 'Ananya Gupta',
      restaurant: 'Himalayan Momos Hub',
      items: ['Steamed Veg Momos', 'Chilli Garlic Noodles'],
      totalInr: 290,
      status: 'delivered',
      deliveredMinutesLate: 0,
      priorRefundClaims: 0,
      paymentMethod: 'UPI',
      deliveredAt: new Date(now - 72 * 3600_000).toISOString(),
      refundIssuedInr: 0,
      escalated: false,
    },
  ];
  return new Map(orders.map((o) => [o.orderId, o]));
}
