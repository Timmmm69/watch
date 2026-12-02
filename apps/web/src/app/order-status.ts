export const orderStatuses: Record<string, string> = {
  PLACED: "Оформлен", CONFIRMED: "Подтверждён", FULFILLING: "Собирается",
  READY_FOR_PICKUP: "Готов к выдаче", SHIPPED: "Отправлен", DELIVERED: "Доставлен", COMPLETED: "Завершён",
  CANCELLED: "Отменён", DELIVERY_FAILED: "Не доставлен"
};

export function orderStatusLabel(status: string, pickup = false) {
  return pickup && status === "DELIVERED" ? "Выдан" : orderStatuses[status] ?? status;
}
