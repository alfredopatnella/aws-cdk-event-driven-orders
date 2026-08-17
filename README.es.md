# AWS CDK Event-Driven Orders

🌐 Idioma: [English](README.md) | **Español**

**Amazon API Gateway → Amazon EventBridge → Múltiples consumidores independientes**

Este proyecto educativo está documentado tanto en inglés como en español.

Este proyecto demuestra cómo un solo evento de dominio puede desencadenar
múltiples reacciones independientes **sin que el productor necesite conocer
quiénes son esos consumidores**. Es un ejemplo completo y desplegable de
AWS CDK (TypeScript), construido para enseñar arquitectura orientada a
eventos — no es un framework ni una plantilla de inicio.

Un [sitio explicativo estático](website/es/index.html) recorre el mismo
material de forma visual; este README es la referencia detallada. La
documentación más profunda vive en [`docs/es/`](docs/es/).

---

## Tabla de contenidos

- [El problema: productores fuertemente acoplados](#el-problema-productores-fuertemente-acoplados)
- [Arquitectura](#arquitectura)
- [Escenario de negocio](#escenario-de-negocio)
- [Anatomía de un evento de EventBridge](#anatomía-de-un-evento-de-eventbridge)
- [Flujo de la solicitud y del evento](#flujo-de-la-solicitud-y-del-evento)
- [Bus de eventos personalizado de EventBridge](#bus-de-eventos-personalizado-de-eventbridge)
- [Reglas de EventBridge y filtrado de eventos](#reglas-de-eventbridge-y-filtrado-de-eventos)
- [Fan-out: cómo un evento llega a varios consumidores](#fan-out-cómo-un-evento-llega-a-varios-consumidores)
- [Agregar un nuevo consumidor](#agregar-un-nuevo-consumidor)
- [Fallos simulados](#fallos-simulados)
- [Reintentos y colas de mensajes fallidos (DLQ) de destino](#reintentos-y-colas-de-mensajes-fallidos-dlq-de-destino)
- [Aislamiento de fallos](#aislamiento-de-fallos)
- [Fallo del consumidor vs. fallo de entrega al destino](#fallo-del-consumidor-vs-fallo-de-entrega-al-destino)
- [Esquemas de eventos](#esquemas-de-eventos)
- [Versionado de eventos](#versionado-de-eventos)
- [Propiedad de los eventos: eventos vs. comandos](#propiedad-de-los-eventos-eventos-vs-comandos)
- [EventBridge vs. invocación directa de Lambda](#eventbridge-vs-invocación-directa-de-lambda)
- [EventBridge vs. SQS](#eventbridge-vs-sqs)
- [Tabla comparativa](#tabla-comparativa)
- [Tipos de destino de EventBridge](#tipos-de-destino-de-eventbridge)
- [Recursos creados](#recursos-creados)
- [Estructura del repositorio](#estructura-del-repositorio)
- [Pruebas del sistema](#pruebas-del-sistema)
- [Despliegue](#despliegue)
- [Eliminación de recursos](#eliminación-de-recursos)
- [¿Qué cambiaría para producción?](#qué-cambiaría-para-producción)
- [Alternativas arquitectónicas](#alternativas-arquitectónicas)
- [Para profundizar más](#para-profundizar-más)

---

## El problema: productores fuertemente acoplados

Un primer diseño natural para "crear un pedido debe reservar inventario,
notificar al cliente y registrar un rastro de auditoría" es simplemente
llamar a los tres directamente desde la API de pedidos:

```text
Order API
   |
   +--> Inventory Lambda
   |
   +--> Notification Lambda
   |
   +--> Audit service
```

Esto funciona — hasta que deja de escalar como organización:

- El productor debe conocer a **todos y cada uno** de los consumidores.
- Agregar un nuevo consumidor implica cambiar (y volver a desplegar) el productor.
- Los fallos se vuelven más difíciles de aislar — ¿falló el *pedido* o falló la *notificación*?
- El productor acumula permisos de AWS IAM y dependencias en tiempo de ejecución de servicios que no le pertenecen.
- El acoplamiento de despliegue aumenta: modificar la lógica de Inventario puede implicar volver a desplegar la API de pedidos.

En su lugar, este proyecto hace lo siguiente:

```text
Order API
    |
    v
EventBridge
    |
    +--> Inventory
    +--> Notification
    +--> Audit
```

El productor emite **`OrderCreated`** — un hecho — y los consumidores
independientes deciden por sí mismos si les interesa. El productor publica
el evento sin necesitar conocer qué componentes lo consumirán: agregar,
quitar o cambiar un consumidor nunca toca al productor.

---

## Arquitectura

```mermaid
flowchart LR
    Cliente --> API[Amazon API Gateway]
    API --> Producer[Lambda Productora de Pedidos]
    Producer -->|PutEvents| Bus[Bus de eventos personalizado de Amazon EventBridge]

    Bus -->|OrderCreated| Inventory[Lambda de Inventario]
    Bus -->|OrderCreated| Notification[Lambda de Notificaciones]
    Bus -->|OrderCreated| Audit[Cola SQS de Auditoría]
    Bus -->|"OrderCreated (total >= 100)"| HighValue[Cola SQS de Pedidos de Alto Valor]

    Inventory -. entrega fallida .-> InventoryDLQ[DLQ del destino Inventario]
    Notification -. entrega fallida .-> NotificationDLQ[DLQ del destino Notificaciones]
```

La regla `HighValueOrdersQueue` / `high-value-order-created` es una
**adición educativa** pequeña y claramente identificada, construida sobre
el escenario "central" de tres consumidores (Inventario / Notificaciones /
Auditoría) — existe únicamente para demostrar el filtrado basado en
contenido de EventBridge sin agregar una cuarta Lambda. Consulta
[Reglas de EventBridge y filtrado de eventos](#reglas-de-eventbridge-y-filtrado-de-eventos).

El código de la Lambda Productora de Pedidos nunca importa ni hace
referencia a Inventario, Notificaciones, la cola de auditoría ni la cola de
pedidos de alto valor. Revisa `src/producer/handler.ts` — solo conoce el
cliente de EventBridge y el contrato de eventos compartido en
`src/shared/events.ts`.

---

## Escenario de negocio

Un ejemplo de comercio ficticio deliberadamente simple. Un cliente crea un pedido:

```json
{
  "customerId": "customer-123",
  "customerEmail": "demo@example.com",
  "items": [
    { "productId": "product-101", "quantity": 2, "unitPrice": 25 }
  ]
}
```

La API de pedidos valida la solicitud, asigna un `orderId`, calcula el
`total` y publica `OrderCreated`. Nada de lo que ocurre después es real:

- La reserva de inventario está **simulada** (se registra en el log, no se persiste).
- El envío de la notificación está **simulado** (se registra en el log, no se envía).
- No existe base de datos de pedidos, ni procesamiento de pagos, ni autenticación.

El objetivo es enseñar el cableado orientado a eventos, no construir
software de comercio electrónico real.

---

## Anatomía de un evento de EventBridge

```json
{
  "version": "0",
  "id": "9f8e7d6c-1234-4a5b-9c0d-abcdef012345",
  "detail-type": "OrderCreated",
  "source": "sample.orders",
  "account": "123456789012",
  "time": "2026-08-17T12:00:00Z",
  "region": "us-east-1",
  "resources": [],
  "detail": {
    "version": "1.0",
    "orderId": "b0e5b1d2-3f4a-4c5d-9e0f-1a2b3c4d5e6f",
    "customerId": "customer-123",
    "customerEmail": "demo@example.com",
    "total": 50,
    "currency": "USD",
    "items": [
      { "productId": "product-101", "quantity": 2, "unitPrice": 25 }
    ],
    "createdAt": "2026-08-17T12:00:00Z"
  }
}
```

| Campo | Qué es |
|---|---|
| `version` (nivel superior) | **Versión del sobre (envelope) de EventBridge.** La define AWS; actualmente siempre `"0"`. |
| `id` | ID único que EventBridge asigna a esta entrega. |
| `detail-type` | El nombre de nuestro evento: `OrderCreated`. |
| `source` | El espacio de nombres de nuestro evento: `sample.orders`. |
| `time`, `region`, `account` | Metadatos estándar del sobre. |
| `detail` | **Nuestra carga útil de negocio** — el objeto `OrderCreatedV1` real. |
| `detail.version` | **La versión de nuestro contrato de negocio.** Un concepto distinto de la `version` del sobre mencionada arriba — consulta [Versionado de eventos](#versionado-de-eventos). |

Ten cuidado de no confundir "versión del sobre de EventBridge" con
"versión del esquema de nuestro evento de dominio" — son números que no
tienen relación entre sí y que coinciden en el nombre del campo pero viven
en niveles de anidamiento distintos.

---

## Flujo de la solicitud y del evento

```mermaid
sequenceDiagram
    participant Cliente
    participant API as Amazon API Gateway
    participant Producer as Lambda Productora
    participant Bus as Amazon EventBridge
    participant Inventory as Lambda de Inventario
    participant Notification as Lambda de Notificaciones
    participant Audit as Cola de Auditoría

    Cliente->>API: POST /orders
    API->>Producer: Invocar
    Producer->>Bus: PutEvents(OrderCreated)
    Producer-->>Cliente: 202 Accepted

    Bus->>Inventory: OrderCreated
    Bus->>Notification: OrderCreated
    Bus->>Audit: OrderCreated
```

Paso a paso:

1. El cliente llama a `POST /orders`.
2. Amazon API Gateway invoca la Lambda Productora de Pedidos.
3. El productor valida la solicitud.
4. El productor genera un `orderId` y calcula el `total`.
5. El productor construye un objeto de detalle `OrderCreatedV1`.
6. El productor llama a `PutEvents` de EventBridge contra el bus personalizado.
7. EventBridge recibe el evento en `OrdersEventBus`.
8. EventBridge evalúa **las cuatro reglas de forma independiente**.
9. Las reglas que coinciden envían el evento a sus propios destinos.
10. La Lambda de Inventario reacciona.
11. La Lambda de Notificaciones reacciona — de forma independiente, no porque Inventario lo haya hecho.
12. La regla de Auditoría envía una copia directamente a Amazon SQS, sin ninguna Lambda de por medio.
13. Un fallo en un destino no deshace la entrega a ningún otro destino.

El `202 Accepted` de la API significa **"este hecho quedó registrado"**, no
"todos los consumidores posteriores terminaron su trabajo". Consulta
[Fallos simulados](#fallos-simulados) para observar esto directamente.

---

## Bus de eventos personalizado de EventBridge

Este stack aprovisiona su propio `EventBus` — llamado `<stack-name>-orders`,
por ejemplo `AwsCdkEventDrivenOrdersStack-orders` — en lugar de publicar en
el bus **predeterminado (default)** de la cuenta. Razones:

- **Límite de aplicación (application boundary)** — las reglas de este dominio viven en el bus de este dominio, sin mezclarse con las de nadie más.
- **Propiedad más clara** — cada regla de este bus pertenece al sistema de pedidos.
- **Alcance de AWS IAM más sencillo** — el productor recibe el permiso `events:PutEvents` sobre el ARN de este bus específicamente, no sobre toda la cuenta.
- **Separación de los eventos de servicios de AWS** — el bus predeterminado también transporta eventos nativos de cambio de estado de servicios de AWS; un bus dedicado evita que algún patrón coincida accidentalmente con tráfico ajeno.

---

## Reglas de EventBridge y filtrado de eventos

Existen cuatro reglas en `OrdersEventBus`, cada una evaluada de forma
independiente por EventBridge:

| Nombre de la regla | Patrón de evento | Destino |
|---|---|---|
| `<stack-name>-order-created-to-inventory` | `{"source": ["sample.orders"], "detail-type": ["OrderCreated"]}` | Lambda de Inventario |
| `<stack-name>-order-created-to-notification` | mismo patrón | Lambda de Notificaciones |
| `<stack-name>-order-created-to-audit` | mismo patrón | Cola SQS de Auditoría |
| `<stack-name>-high-value-order-created` | patrón anterior **más** `"detail": {"total": [{"numeric": [">=", 100]}]}` | Cola SQS de pedidos de alto valor *(solo educativa)* |

El patrón base:

```json
{
  "source": ["sample.orders"],
  "detail-type": ["OrderCreated"]
}
```

El ejemplo de filtrado basado en contenido — pedidos de alto valor:

```json
{
  "source": ["sample.orders"],
  "detail-type": ["OrderCreated"],
  "detail": {
    "total": [
      { "numeric": [">=", 100] }
    ]
  }
}
```

EventBridge evalúa este filtro **sin ningún código de aplicación**. El
productor no contiene ninguna rama `if (order.total >= 100) { ... }` en
ningún lugar — abre `src/producer/handler.ts` y compruébalo. La decisión de
enrutamiento pertenece por completo a la regla de EventBridge.

> La regla de alto valor y su cola son una adición deliberadamente pequeña
> sobre el escenario "central" de tres consumidores, agregada específicamente
> para enseñar el filtrado basado en contenido. No pretende representar un
> flujo de trabajo real de producción — consulta
> `lib/aws-cdk-event-driven-orders-stack.ts` para el comentario que lo explica.

---

## Fan-out: cómo un evento llega a varios consumidores

```text
                   OrderCreated
                        |
              +---------+---------+
              |         |         |
              v         v         v
          Inventory  Notify     Audit
```

Cada destino recibe su **propia entrega independiente**. Que un destino
tenga éxito o falle no afecta a los demás — no hay transacción compartida,
ni garantía de orden entre destinos, ni reversión (rollback).

---

## Agregar un nuevo consumidor

Hoy:

```text
Order API
    |
    v
EventBridge
    |
    +--> Inventory
    +--> Notification
    +--> Audit
```

Aparece un nuevo requisito (por ejemplo, un consumidor de analítica):

```text
Order API
    |
    v
EventBridge
    |
    +--> Inventory
    +--> Notification
    +--> Audit
    +--> Analytics
```

Agregas una nueva regla y destino de EventBridge. **El productor no
cambia.** Esto es acoplamiento débil en la práctica: el costo de agregar un
consumidor es "escribir una regla", no "coordinar un despliegue del
productor".

---

## Fallos simulados

Para hacer observable el comportamiento de reintentos y aislamiento de
fallos, el cuerpo de la solicitud puede incluir opcionalmente:

```json
{ "simulateFailure": "inventory" }
```

o:

```json
{ "simulateFailure": "notification" }
```

El productor copia este campo directamente en el detalle de
`OrderCreatedV1` (consulta `OrderCreatedV1.simulateFailure` en
`src/shared/events.ts`), y el consumidor indicado lanza una excepción de
forma intencional:

```text
Simulated inventory processing failure
```

> **Este es un mecanismo únicamente de demostración, no un patrón de
> producción.** Codificar instrucciones de "por favor, falla" dentro de un
> evento de dominio no es algo que deba llevarse a un sistema real — un
> evento real solo debería describir un hecho que ya ocurrió. Consulta
> `docs/es/security.md`.

---

## Reintentos y colas de mensajes fallidos (DLQ) de destino

```text
Event
  |
  v
Target invocation
  |
  X failure
  |
  v
EventBridge retry
  |
  X failure
  |
  v
Retry exhausted
  |
  v
Target DLQ
```

Los destinos Lambda de Inventario y Notificaciones están configurados con:

- `maximumRetryAttempts`: **2**
- `maximumEventAge`: **1800 segundos (30 minutos)**

Estos son valores pensados para la demostración, elegidos para que puedas
observar un fallo llegar a una cola de mensajes fallidos (Dead-Letter Queue
o DLQ) en cuestión de minutos — **no** son los valores predeterminados de
AWS (185 reintentos durante 24 horas).

Lo que ocurre exactamente: EventBridge intenta la entrega a un destino. Si
esa invocación falla, EventBridge reintenta **únicamente ese destino**,
según su política de reintentos. Una vez que se agotan los reintentos (o el
evento supera los 30 minutos de antigüedad), y si ese destino tiene
configurada una `deadLetterQueue`, EventBridge envía el evento allí.
EventBridge **no** reintenta indefinidamente, y esto no afecta la entrega a
ningún otro destino.

**Esta es una DLQ de destino de EventBridge, no una DLQ de
consumidor/worker de Amazon SQS.**

```text
DLQ de destino de EventBridge (lo que hace este proyecto):
  EventBridge --(intento de entrega)--> destino Lambda --(agotado)--> DLQ de destino

DLQ de consumidor/worker de SQS (un patrón distinto, no relacionado):
  Productor --> cola SQS --(el consumidor sondea, falla, expira el tiempo de visibilidad, se repite)--> política de redirección (redrive policy) --> DLQ
```

Solo existen `InventoryTargetDlq` y `NotificationTargetDlq` en este stack.
Los destinos SQS de Auditoría y de pedidos de alto valor **no** tienen DLQ
configurada — que Amazon SQS acepte una entrega de EventBridge prácticamente
siempre tiene éxito, salvo un problema de permisos o de limitación de
solicitudes (throttling), por lo que una DLQ ahí enseña menos.

---

## Aislamiento de fallos

```mermaid
sequenceDiagram
    participant Bus as Amazon EventBridge
    participant Inventory as Lambda de Inventario
    participant Notification as Lambda de Notificaciones
    participant InventoryDLQ as DLQ del destino Inventario

    Bus->>Inventory: OrderCreated
    Inventory-->>Bus: Falla

    Bus->>Notification: OrderCreated
    Notification-->>Bus: Éxito

    Bus->>Inventory: Reintento
    Inventory-->>Bus: Falla

    Bus->>InventoryDLQ: Evento fallido
```

```text
             OrderCreated
                  |
        +---------+---------+
        |         |         |
        v         v         v
   Inventory   Notify     Audit
      FAIL       OK         OK
        |
   Reintento (x2)
        |
     Agotado
        |
        v
  Inventory Target DLQ
```

Notificaciones y Auditoría se mantienen exitosos durante todo el proceso.
**EventBridge no revierte entregas exitosas** porque un destino hermano
haya fallado — este es uno de los beneficios centrales de la arquitectura.

---

## Fallo del consumidor vs. fallo de entrega al destino

Son conceptos relacionados pero distintos, y vale la pena ser preciso:

- Un **fallo de negocio del consumidor** ocurre cuando la Lambda de
  Inventario o de Notificaciones lanza una excepción (por ejemplo, la ruta
  de fallo simulado, o un error real).
- Un **fallo de entrega de destino de EventBridge** es la contabilidad
  propia de EventBridge: intentó invocar un destino, esa invocación no tuvo
  éxito y (después de los reintentos) EventBridge enruta el evento a la DLQ
  de ese destino.

En el caso de un destino Lambda, una excepción lanzada provoca directamente
un fallo de entrega de destino — ese es el mecanismo que demuestra este
ejemplo. Pero distintos tipos de destino tienen semánticas de fallo
distintas (un destino SQS que falla normalmente indica un problema de
permisos o de throttling, no que "falló la lógica de negocio", ya que SQS
no ejecuta lógica de negocio alguna). No generalices "un consumidor lanza
una excepción → lo mismo ocurre en todas partes".

---

## Esquemas de eventos

`schemas/order-created-v1.json` es un JSON Schema (borrador 2020-12) que
describe el detalle de negocio de `OrderCreated` — la misma forma que la
interfaz de TypeScript `OrderCreatedV1` en `src/shared/events.ts`. Existe
para:

- documentar el contrato en una forma que tanto personas como herramientas puedan leer,
- darle a los equipos productores y consumidores algo concreto sobre lo cual ponerse de acuerdo,
- servir de base para futuras herramientas de validación o generación de código.

**Este repositorio no aprovisiona un recurso de Schema Registry de Amazon
EventBridge.** En producción, el Schema Registry integrado de EventBridge
puede descubrir esquemas a partir del tráfico real del bus, o aceptar
esquemas registrados explícitamente, y generar enlaces (bindings)
fuertemente tipados. Ese sería un siguiente paso razonable que este
proyecto deja fuera de forma intencional, para evitar agregar
infraestructura que no cambia la forma en que se lee la arquitectura
central. Consulta `docs/es/architecture.md` para más detalle.

---

## Versionado de eventos

`detail.version` es `"1.0"` para todos los eventos que este proyecto emite
hoy. Principios que sigue este proyecto:

- **Preferir cambios aditivos.** Agregar campos opcionales nuevos no requiere incrementar la versión.
- **Los consumidores deben tolerar campos que no usan.** No falles al analizar (parsear) campos desconocidos.
- **No cambies el significado de un campo en silencio.** Eso es un cambio disruptivo (breaking change) aunque el tipo de dato no cambie.
- **Los cambios disruptivos pueden justificar una nueva versión** (`"2.0"`), potencialmente como un nuevo `detail-type` para que los consumidores antiguos y nuevos puedan coexistir durante la migración.
- **Productores y consumidores deben acordar un contrato estable** — para eso existe `schemas/order-created-v1.json`.

```json
// v1.0, tal como se publica
{ "version": "1.0", "orderId": "...", "total": 75 }
```

```json
// sigue siendo v1.0 — aditivo, sin romper compatibilidad
{ "version": "1.0", "orderId": "...", "total": 75, "salesChannel": "web" }
```

```json
// v2.0 — reservado para cambios genuinamente disruptivos
{ "version": "2.0", "orderId": "..." /* ... */ }
```

¿Qué ocurre cuando cambia `OrderCreated`? Ten en cuenta que Inventario solo
lee `orderId` e `items`; Notificaciones solo lee `customerEmail`; y la cola
de Auditoría efectivamente almacena el evento completo. Un productor que
modifica el evento debe pensar en **todos** sus consumidores, no solo en el
que motivó el cambio — este repositorio no construye un framework de
migración elaborado, porque para un sistema de este tamaño la disciplina de
"preferir cambios aditivos, versionar deliberadamente" es la lección real.

---

## Propiedad de los eventos: eventos vs. comandos

`OrderCreated` es un **evento de dominio** propiedad del lado del sistema
que produce los pedidos. Debe modelarse en función de lo que ocurrió, no en
función de las necesidades internas de implementación de un consumidor en
particular.

- **Evento** — `OrderCreated`: *"Esto ocurrió."* Sin expectativa de una respuesta específica.
- **Comando** — un hipotético `SendOrderConfirmationEmail`: *"Por favor, haz esto."* Dirigido a un manejador (handler) específico.

Este proyecto solo publica eventos. Cada consumidor decide por sí mismo si
reaccionar y cómo hacerlo — el productor nunca les emite un comando.

---

## EventBridge vs. invocación directa de Lambda

**Invocación directa**

```text
Order Lambda
   |
   +--> Inventory Lambda
   +--> Notification Lambda
```

Ventajas: simple, explícita, bajo nivel de complejidad conceptual, útil
para operaciones fuertemente coordinadas.

Desventajas: el productor debe conocer a los consumidores; agregar
consumidores cambia el productor; el productor acumula permisos de AWS
IAM; mayor acoplamiento en tiempo de ejecución y de despliegue; la lógica
de manejo de fallos tiende a filtrarse hacia el productor.

**EventBridge**

```text
Order Producer
       |
       v
   EventBridge
       |
   +---+---+
   |       |
   v       v
Consumer Consumer
```

Ventajas: acoplamiento débil, consumidores independientes, filtrado basado
en reglas, fan-out sencillo, tipos de destino heterogéneos, los
consumidores evolucionan de forma independiente.

Contrapartidas (tradeoffs): consistencia eventual; el rastreo distribuido y
la depuración son más difíciles; los contratos de eventos requieren
gobernanza; más infraestructura en general; el manejo de fallos asíncronos
requiere monitoreo activo.

Ninguno de los dos es universalmente mejor — resuelven problemas distintos.
La invocación directa suele ser la opción *correcta* para un número
reducido de operaciones fuertemente coordinadas donde importa la
confirmación síncrona.

---

## EventBridge vs. SQS

**Amazon SQS** — preocupación principal: *"¿Quién debería procesar este trabajo?"*

```text
Producer
   |
   v
 Queue
   |
   v
Worker
```

Útil para: colas de trabajo, buffering, contrapresión (backpressure),
consumo controlado, procesamiento asíncrono duradero.

**Amazon EventBridge** — preocupación principal: *"¿A quién le interesa este evento?"*

```text
Producer
   |
   v
Event Bus
   |
   +--> Consumer A
   +--> Consumer B
   +--> Consumer C
```

Útil para: enrutamiento de eventos, fan-out, integración, filtrado basado
en contenido, acoplamiento débil entre publicadores y suscriptores.

**Son complementarios, no mutuamente excluyentes** — este repositorio lo
demuestra usando `EventBridge → SQS` para la cola de Auditoría. Amazon
EventBridge decide *quién* recibe una copia del evento; Amazon SQS la
retiene de forma duradera para quien eventualmente la consuma. Obtienes el
enrutamiento/filtrado de EventBridge *y* el buffering duradero de SQS, cada
uno haciendo lo que mejor sabe hacer.

---

## Tabla comparativa

| Aspecto | Lambda directa | Amazon SQS | Amazon EventBridge |
|---|---|---|---|
| Acoplamiento | Mayor | Moderado | Bajo |
| Fan-out | Manual | No es su uso principal | Nativo |
| Buffering | No | Fuerte | No es una cola de trabajo |
| Contrapresión (backpressure) | Limitada | Fuerte | Mecanismo distinto |
| Filtrado | Código de aplicación | Limitado / del lado del consumidor | Patrones de eventos enriquecidos |
| Múltiples consumidores | Manual | Requiere decisiones de arquitectura | Natural |
| Enrutamiento | Código de aplicación | Orientado a colas | Impulsado por reglas |
| Patrón principal | RPC / llamada a función | Cola de trabajo | Bus de eventos |

---

## Tipos de destino de EventBridge

Las reglas de EventBridge pueden enrutar los eventos que coinciden hacia
varios tipos de destino de AWS, incluyendo AWS Lambda, Amazon SQS, AWS Step
Functions, Amazon SNS, destinos de API (API destinations), otros buses de
EventBridge y otros destinos de servicios de AWS compatibles. Este proyecto
solo usa lo que necesita para enseñar el concepto con claridad:

```text
Lambda   (Inventory)
Lambda   (Notification)
SQS      (Audit, High-Value Orders)
```

No se agregó ningún servicio únicamente para demostrar todos los tipos de
destino posibles.

---

## Recursos creados

| Recurso | Propósito |
|---|---|
| API REST de Amazon API Gateway (`<stack-name>-orders-api`) | Endpoint público `POST /orders` |
| Lambda Productora de Pedidos | Valida las solicitudes, publica `OrderCreated` |
| Bus personalizado de Amazon EventBridge (`<stack-name>-orders`) | Enruta los eventos de esta aplicación, separado del bus predeterminado |
| 4 reglas de Amazon EventBridge | Inventario, Notificaciones, Auditoría y el filtro educativo de alto valor |
| Lambda de Inventario | Simula la reserva de inventario |
| Lambda de Notificaciones | Simula el envío de una confirmación de pedido |
| Cola SQS de Auditoría | Copia duradera de cada evento `OrderCreated`, sin ninguna Lambda de por medio |
| Cola SQS de pedidos de alto valor | Destino de demostración de filtrado por contenido, solo educativo |
| DLQ de destino de Inventario (Amazon SQS) | Captura eventos que EventBridge no pudo entregar a Inventario tras los reintentos |
| DLQ de destino de Notificaciones (Amazon SQS) | Lo mismo, para Notificaciones |
| Grupos de logs de Amazon CloudWatch (×3) | Uno por Lambda, retención de 1 semana, logs estructurados |
| 3 alarmas de Amazon CloudWatch | DLQ de Inventario > 0, DLQ de Notificaciones > 0, errores del productor > 0 |

No se aprovisionan recursos de registro de esquemas (schema registry),
archivos (archives), tópicos de Amazon SNS ni recursos de autenticación —
consulta [Esquemas de eventos](#esquemas-de-eventos) y
[¿Qué cambiaría para producción?](#qué-cambiaría-para-producción).

---

## Estructura del repositorio

```text
aws-cdk-event-driven-orders/
├── README.md
├── README.es.md
├── package.json / cdk.json / tsconfig.json / jest.config.js
│
├── bin/
│   └── aws-cdk-event-driven-orders.ts   # Punto de entrada de la app CDK
│
├── lib/
│   └── aws-cdk-event-driven-orders-stack.ts   # El stack completo
│
├── src/
│   ├── producer/handler.ts        # API Gateway -> EventBridge
│   ├── inventory/handler.ts       # Consumidor de EventBridge
│   ├── notification/handler.ts    # Consumidor de EventBridge
│   └── shared/events.ts           # Contrato OrderCreatedV1 + constantes
│
├── schemas/
│   └── order-created-v1.json      # JSON Schema del detalle del evento
│
├── docs/
│   ├── architecture.md
│   ├── security.md
│   ├── cost-considerations.md
│   ├── troubleshooting.md
│   └── es/
│       ├── architecture.md
│       ├── security.md
│       ├── cost-considerations.md
│       └── troubleshooting.md
│
├── website/
│   ├── index.html                 # Explicación educativa estática (inglés)
│   ├── styles.css
│   └── es/
│       └── index.html             # Explicación educativa estática (español)
│
└── test/
    ├── stack.test.ts              # Aserciones de CDK sobre la plantilla sintetizada
    ├── producer-handler.test.ts
    ├── inventory-handler.test.ts
    ├── notification-handler.test.ts
    └── event-contract.test.ts
```

---

## Pruebas del sistema

Después de desplegar (consulta [Despliegue](#despliegue)), obtén el valor
de salida `ApiUrl`.

**Pedido normal:**

```bash
curl -X POST "$API_URL/orders" \
  -H "Content-Type: application/json" \
  -d '{
    "customerId": "customer-123",
    "customerEmail": "demo@example.com",
    "items": [
      { "productId": "product-101", "quantity": 2, "unitPrice": 25 }
    ]
  }'
```

**Simular un fallo de Inventario:**

```bash
curl -X POST "$API_URL/orders" \
  -H "Content-Type: application/json" \
  -d '{
    "customerId": "customer-123",
    "customerEmail": "demo@example.com",
    "items": [
      { "productId": "product-101", "quantity": 2, "unitPrice": 25 }
    ],
    "simulateFailure": "inventory"
  }'
```

**Disparar el filtro educativo de pedidos de alto valor** (total >= 100):

```bash
curl -X POST "$API_URL/orders" \
  -H "Content-Type: application/json" \
  -d '{
    "customerId": "customer-123",
    "customerEmail": "demo@example.com",
    "items": [
      { "productId": "product-101", "quantity": 5, "unitPrice": 25 }
    ]
  }'
```

Qué revisar después:

- **Logs de la Lambda Productora** — Amazon CloudWatch Logs, `/aws/lambda/<stack-name>-order-producer`
- **Logs de la Lambda de Inventario** — `/aws/lambda/<stack-name>-inventory`
- **Logs de la Lambda de Notificaciones** — `/aws/lambda/<stack-name>-notification`
- **Cola de Auditoría** — debería contener una copia de cada pedido:
  ```bash
  aws sqs receive-message --queue-url <AuditQueueUrl-output> --max-number-of-messages 10
  ```
- **DLQ de destino** — debería contener el pedido fallido una vez agotados los reintentos:
  ```bash
  aws sqs receive-message --queue-url <InventoryDlqUrl-output> --max-number-of-messages 10
  ```
- **Reglas de EventBridge** — confirma el estado y el patrón:
  ```bash
  aws events describe-rule --name <stack-name>-order-created-to-inventory --event-bus-name <stack-name>-orders
  ```
- **Métricas de error de Lambda** — métrica `Errors` de `AWS/Lambda` en Amazon CloudWatch, por función.

Consulta `docs/es/troubleshooting.md` para una guía de diagnóstico completa.

---

## Despliegue

```bash
npm install
npm run build
npm test
npx cdk synth
npx cdk diff
npx cdk deploy
```

Si este es el primer despliegue de CDK en esta cuenta/región de AWS,
primero haz el bootstrap (una configuración única, no necesaria en cada
despliegue):

```bash
npx cdk bootstrap
```

Después de `cdk deploy`, anota los valores de salida (outputs) impresos —
`ApiUrl`, `EventBusName`, `EventBusArn`, `AuditQueueUrl`,
`HighValueOrdersQueueUrl`, `InventoryDlqUrl`, `NotificationDlqUrl` —
necesitarás `ApiUrl` para los comandos `curl` anteriores.

---

## Eliminación de recursos

```bash
npx cdk destroy
```

Todos los recursos de este stack (las funciones Lambda, la API, el bus de
eventos, las colas de Amazon SQS y los grupos de logs de Amazon CloudWatch)
están configurados con una política de eliminación (`removalPolicy`)
`DESTROY`, apropiada para un despliegue educativo desechable — de modo que
`cdk destroy` los elimina limpiamente en lugar de dejar recursos huérfanos.

---

## ¿Qué cambiaría para producción?

Este ejemplo es intencionalmente incompleto para uso en producción.
Implementado en este ejemplo vs. recomendado para producción:

| Área | Implementado aquí | Recomendado para producción |
|---|---|---|
| Autenticación de la API | Ninguna | Clave de API / autenticación AWS IAM / Amazon Cognito / autorizador JWT |
| Limitación de solicitudes (rate limiting) | Ninguna | Planes de uso de API Gateway, AWS WAF |
| Persistencia de pedidos | Ninguna (simulada) | Un almacén de datos real, escrituras idempotentes |
| Inventario / notificaciones | Simulados, solo registrados en logs | Integraciones reales, consumidores idempotentes |
| Validación de eventos | Verificaciones de tipo manuales | Validación de esquema contra `schemas/order-created-v1.json` |
| Gobernanza de esquemas | Archivo JSON Schema en el repositorio | Schema Registry de EventBridge, proceso formal de propiedad |
| Correlación / trazabilidad | Solo logs estructurados | IDs de correlación, AWS X-Ray o trazabilidad distribuida equivalente |
| Observabilidad | 3 alarmas básicas de CloudWatch, sin notificación a guardia (paging) | Alarmas conectadas a un sistema real de guardia/notificaciones, paneles (dashboards) |
| Manejo de DLQ | Inspección manual | Procedimiento documentado de reproceso (replay), alertas automatizadas |
| Archivo y reproducción de eventos (archive/replay) | **No aprovisionado** | EventBridge Archive para recuperación / pruebas basadas en reproducción |
| Entornos | Un solo stack/cuenta | Buses aislados de desarrollo/staging/producción, posiblemente entre cuentas |
| CI/CD | Ninguno | Pipeline automatizado de compilación/pruebas/despliegue |
| Pruebas | Pruebas unitarias + aserciones de CDK | Pruebas de integración, pruebas de contrato, pruebas de carga |
| Manejo de PII | `customerEmail` fluye sin protección por eventos, logs y DLQ | Minimizar/redactar PII, revisar la retención en cada lugar donde aparece |
| Cifrado | Cifrado predeterminado administrado por AWS | Claves de AWS KMS administradas por el cliente donde se requiera |

Consulta `docs/es/security.md` y `docs/es/cost-considerations.md` para más
detalle sobre varios de estos puntos.

---

## Alternativas arquitectónicas

- **Invocación directa de Lambda** — mejor cuando un productor invoca intencionalmente una operación conocida y el acoplamiento fuerte es aceptable.
- **Amazon SQS** — mejor cuando el buffering duradero, la contrapresión y la distribución del trabajo entre un grupo de workers son el requisito central.
- **Amazon SNS** — fan-out de publicación/suscripción, especialmente para patrones simples de notificación; modelo de filtrado más simple que EventBridge.
- **Amazon EventBridge** (este proyecto) — muchos sistemas independientes reaccionando a hechos de dominio, con enrutamiento basado en reglas.
- **AWS Step Functions** — cuando quieres orquestación (un coordinador que secuencia explícitamente los pasos) en lugar de coreografía.
- **Amazon EventBridge Pipes** — vale la pena conocerlo para integraciones punto a punto donde el filtrado/transformación/enriquecimiento integrados pueden reemplazar Lambdas de "pegamento". No se usa en este ejemplo.

Este repositorio se compromete con una sola arquitectura — coreografía con
EventBridge — específicamente para que se pueda leer de principio a fin sin
dificultad. Consulta `docs/es/architecture.md` para la discusión de
orquestación vs. coreografía en más profundidad.

---

## Para profundizar más

- [`docs/es/architecture.md`](docs/es/architecture.md) — detalle arquitectónico más profundo, responsabilidades de los componentes, filosofía de versionado
- [`docs/es/security.md`](docs/es/security.md) — límites de confianza, alcance de AWS IAM, qué está implementado vs. recomendado
- [`docs/es/cost-considerations.md`](docs/es/cost-considerations.md) — por qué un solo pedido produce varias operaciones facturables
- [`docs/es/troubleshooting.md`](docs/es/troubleshooting.md) — pasos prácticos de diagnóstico
- [`website/es/index.html`](website/es/index.html) — recorrido visual de todo lo anterior
