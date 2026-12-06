type PricedLine = { qty: number; unitPrice: number; totalPrice: number; customerFixedPrice?: boolean };

export function calculateCartPricing(lines: PricedLine[], rate: number) {
  const subtotal = lines.reduce((sum, line) => sum + line.qty * line.unitPrice, 0);
  const fixed = lines.filter(line => line.customerFixedPrice).reduce((sum, line) => sum + line.totalPrice, 0);
  const discountable = lines.filter(line => !line.customerFixedPrice).reduce((sum, line) => sum + line.totalPrice, 0);
  const total = Math.max(0, Math.round((fixed + discountable * (1 - rate / 100)) * 100) / 100);
  return { subtotal, total, discount: Math.round((subtotal - total) * 100) / 100 };
}

export function finalLineTotal(line: PricedLine, rate: number) {
  return line.totalPrice * (line.customerFixedPrice ? 1 : 1 - rate / 100);
}
