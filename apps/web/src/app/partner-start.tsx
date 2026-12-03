import Link from "next/link";
import { salesChannels, type ShopPresentation, type StoreAccess } from "@watch/contracts";

export function partnerStartChannels(access: StoreAccess | undefined, partnersEnabled: boolean, fulfillment?: ShopPresentation["fulfillment"]) {
  const channels = salesChannels(access, partnersEnabled);
  return { ...channels, PARTNER: channels.PARTNER && fulfillment !== "PICKUP" };
}

type Channels = ReturnType<typeof partnerStartChannels>;
type StartProps = { channels: Channels } & (
  { preview: true } | { preview?: false; gettingLink: boolean; onGetLink: () => void }
);

const catalog = "/shop?mode=partner";
const actions = {
  catalog: { label: "Открыть каталог и материалы", href: catalog },
  order: { label: "Оформить заказ клиенту", href: `${catalog}#partner-products` },
  referral: { label: "Получить ссылку" },
};

export function PartnerStart(props: StartProps) {
  const { PARTNER: partner, REFERRAL: referral } = props.channels;
  if (!partner && !referral) return null;

  const first = partner && referral ? "catalog" : partner ? "order" : "referral";
  const copy = {
    catalog: {
      title: "Каталог и материалы",
      text: "Выберите товар, посмотрите цены и возьмите материалы для продажи из его карточки.",
    },
    order: {
      title: "Заказ для клиента",
      text: "Выберите товар, затем укажите цену для клиента и данные получателя.",
    },
    referral: {
      title: "Продажа по ссылке",
      text: "Отправьте ссылку клиенту. Он оформит покупку сам, а комиссия появится в ваших начислениях.",
    },
  }[first];
  const ordered = first === "catalog" ? ["catalog", "order", "referral"] as const
    : first === "order" ? ["order"] as const : ["referral", "catalog"] as const;
  const Heading = props.preview ? "h3" : "h2";

  return <section aria-label={props.preview ? "Первое действие в предпросмотре" : "Первое действие продавца"} className="app-panel space-y-3">
    <Heading className="text-xl font-bold">{copy.title}</Heading>
    <p className="text-ink-secondary">{copy.text}</p>
    <div className="flex flex-col items-stretch gap-2 sm:flex-row sm:flex-wrap sm:items-center">
      {ordered.map(id => {
        const action = actions[id];
        const className = id === first ? "app-button app-button-primary min-h-11 text-center"
          : "app-button min-h-11 text-center";
        if (props.preview) return <span key={id} className={className}>{action.label}</span>;
        return "href" in action ? <Link key={id} className={className} href={action.href}>{action.label}</Link>
          : <button key={id} type="button" className={className} disabled={props.gettingLink}
              onClick={props.onGetLink}>{props.gettingLink ? "Получаем ссылку…" : action.label}</button>;
      })}
    </div>
  </section>;
}
