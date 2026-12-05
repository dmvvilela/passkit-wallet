import { pathToFileURL } from "node:url"
import apn from "@parse/node-apn"
import {
  mountOrderObjectBody,
  type Fulfillment,
  type OrderInstance,
} from "passkit-wallet"
import type { walletobjects_v1 } from "googleapis"

type AppleOrder = Pick<OrderInstance, "orderIdentifier" | "orderTypeIdentifier" | "updatedAt"> & {
  fulfillments: Fulfillment[]
}

type GoogleOrder = Pick<walletobjects_v1.Schema$GenericObject, "id" | "textModulesData">

type ShipmentUpdate = {
  status: "shipped" | "delivered"
  updatedAt: Date
  trackingNumber: string
}

// Load the saved Apple order and its Google object for the same merchant order.
// This example handles one shipment per order.
export function buildShipmentRevision<T extends AppleOrder>(
  savedApple: T,
  savedGoogle: GoogleOrder,
  event: ShipmentUpdate,
) {
  const [shipment] = savedApple.fulfillments
  if (savedApple.fulfillments.length !== 1 || shipment.fulfillmentType !== "shipping") {
    throw new Error("Expected an order with one shipping fulfillment")
  }
  if (!savedGoogle.id) throw new Error("Missing saved Google Wallet object ID")
  const previousTime = Date.parse(savedApple.updatedAt)
  const eventTime = event.updatedAt.getTime()
  if (!Number.isFinite(previousTime) || !Number.isFinite(eventTime)) {
    throw new Error("Expected valid order and event timestamps")
  }
  if (eventTime < previousTime) {
    throw new Error("Shipment event predates the saved order")
  }
  if (eventTime === previousTime &&
      (shipment.status !== event.status || shipment.trackingNumber !== event.trackingNumber)) {
    throw new Error("Conflicting shipment events have the same timestamp")
  }
  if (shipment.status === "delivered" && event.status !== "delivered") {
    throw new Error("The shipment is already delivered")
  }

  const delivered = event.status === "delivered"
  const label = delivered ? "Delivered" : "Shipped"
  const apple = {
    ...savedApple,
    updatedAt: event.updatedAt.toISOString(),
    status: delivered ? "completed" : "open",
    statusDescription: label,
    fulfillments: [{
      ...shipment,
      status: event.status,
      statusDescription: label,
      trackingNumber: event.trackingNumber,
    }],
  }

  // Google replaces the whole textModulesData array in a PATCH. Preserve the
  // order date, estimated delivery and any other modules already on the card.
  const otherModules = (savedGoogle.textModulesData ?? []).filter(
    (module) => module.id !== "status" && module.id !== "tracking_number",
  )
  const google = {
    resourceId: savedGoogle.id,
    requestBody: {
      textModulesData: [
        ...otherModules,
        { id: "status", header: "Status", body: label },
        { id: "tracking_number", header: "Tracking Number", body: event.trackingNumber },
      ],
    },
  }
  return { apple, google }
}

// Use an APNs provider configured with the Order Type ID certificate and key.
export async function refreshAppleOrder(provider: apn.Provider, topic: string, tokens: string[]) {
  if (!tokens.length) return
  const note = new apn.Notification()
  note.topic = topic
  note.rawPayload = {}
  const result = await provider.send(note, tokens)
  if (result.failed.length) throw new Error(`APNs rejected ${result.failed.length} order refreshes`)
}

function preview() {
  const createdAt = "2026-01-28T10:00:00Z"
  const orderURL = "https://shop.example/orders/ORD-12345"
  const initialApple = {
    schemaVersion: 1,
    orderType: "ecommerce",
    orderIdentifier: "order_12345",
    orderTypeIdentifier: "order.com.example.shop",
    orderNumber: "ORD-12345",
    merchant: {
      merchantIdentifier: "merchant.com.example.shop",
      displayName: "Example Shop",
      url: "https://shop.example",
    },
    webServiceURL: "https://shop.example/wallet",
    orderManagementURL: orderURL,
    createdAt,
    updatedAt: createdAt,
    status: "open",
    statusDescription: "Processing",
    fulfillments: [{
      fulfillmentIdentifier: "parcel_1", fulfillmentType: "shipping" as const, status: "processing",
    }],
  }
  const initialGoogle = mountOrderObjectBody("1234567890", {
    classSuffix: "orders",
    objectSuffix: initialApple.orderIdentifier,
    orderNumber: initialApple.orderNumber,
    orderDate: "January 28, 2026",
    orderStatus: "Processing",
    estimatedDelivery: "January 31, 2026",
    trackingNumber: "Awaiting shipment",
    qrCodeUrl: orderURL,
  })
  let apple: AppleOrder = initialApple
  let google: GoogleOrder = initialGoogle
  const events: ShipmentUpdate[] = [
    { status: "shipped", updatedAt: new Date("2026-01-29T14:00:00Z"), trackingNumber: "PKG-0042" },
    { status: "delivered", updatedAt: new Date("2026-01-31T16:00:00Z"), trackingNumber: "PKG-0042" },
  ]
  console.log("Apple order:", apple.orderIdentifier, "| Google object:", google.id)
  console.log("Initial shipment:", apple.fulfillments[0].status)
  for (const event of events) {
    const revision = buildShipmentRevision(apple, google, event)
    apple = revision.apple
    google = { ...google, ...revision.google.requestBody }
    const status = google.textModulesData?.find((module) => module.id === "status")
    console.log(`Apple: ${revision.apple.status} / ${apple.fulfillments[0].status} | Google: ${status?.body} | Tracking: ${event.trackingNumber}`)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) preview()
