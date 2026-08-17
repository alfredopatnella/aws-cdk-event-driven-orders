# Arquitectura

🌐 Idioma: [English](../architecture.md) | **Español**

Este documento profundiza más que el README. Asume que ya leíste el
resumen del README y quieres entender *por qué* el sistema está diseñado
así, no solo qué es lo que despliega.

## Contexto del sistema

Una sola capacidad de cara al cliente — "crear un pedido" — necesita
desencadenar varias reacciones que no tienen relación entre sí: reservar
inventario, notificar al cliente y registrar un rastro de auditoría. Esas
reacciones no tienen nada que ver unas con otras, se ejecutan a velocidades
distintas y pueden agregarse o eliminarse de forma independiente a lo largo
de la vida del sistema. La pregunta arquitectónica que este proyecto
responde es: **¿cómo permites que ocurran reacciones independientes sin
conectar el productor directamente a cada una de ellas?**

La respuesta usada aquí es **coreografía mediante un evento de dominio**:
la API de pedidos publica un hecho (`OrderCreated`) en un bus personalizado
de Amazon EventBridge, y cada parte interesada se suscribe a ese hecho con
su propia regla. Consulta
[Orquestación vs. coreografía](#orquestación-vs-coreografía) más abajo.

## Responsabilidades de los componentes

| Componente | Responsabilidad | NO hace |
|---|---|---|
| Amazon API Gateway (`OrdersApi`) | Acepta `POST /orders` sobre HTTPS, invoca al productor | Lógica de negocio, validación |
| Lambda Productora de Pedidos | Valida la solicitud, calcula `orderId`/`total`, publica `OrderCreated` | Llamar directamente a Inventario, Notificaciones o la cola de auditoría |
| `OrdersEventBus` (bus personalizado de Amazon EventBridge) | Recibe eventos, evalúa cada regla de forma independiente, entrega a los destinos que coinciden | Garantizar el orden entre destinos; garantizar entrega todo-o-nada |
| Lambda de Inventario | Simula la reserva de inventario del pedido | Persistir un estado real de inventario |
| Lambda de Notificaciones | Simula el envío de una confirmación de pedido | Enviar un correo electrónico real |
| Cola SQS de Auditoría | Retiene de forma duradera una copia de cada evento `OrderCreated` | Procesar/interpretar el evento — actualmente ningún worker la vacía |
| Cola SQS de pedidos de alto valor | Solo educativa. Recibe eventos `OrderCreated` donde `detail.total >= 100` | Cualquier cosa relevante para producción — existe únicamente para demostrar filtrado por contenido |
| DLQ de destino (Inventario, Notificaciones) | Capturan eventos que EventBridge no pudo entregar a ese destino específico tras los reintentos | Capturar fallos de procesamiento del *consumidor* de SQS — no hay ningún consumidor para las colas de auditoría/alto valor en este ejemplo |
| Alarmas de Amazon CloudWatch | Avisan cuando una DLQ de destino tiene mensajes, o cuando el productor está fallando | Avisar a alguien — no hay ninguna acción conectada |

## El contrato del evento

Todo evento que emite este proyecto se ve así en el cable:

```json
{
  "version": "0",
  "id": "9f8e7d6c-...",
  "detail-type": "OrderCreated",
  "source": "sample.orders",
  "account": "123456789012",
  "time": "2026-08-17T12:00:00Z",
  "region": "us-east-1",
  "detail": {
    "version": "1.0",
    "orderId": "b0e5...",
    "customerId": "customer-123",
    "customerEmail": "demo@example.com",
    "total": 50,
    "currency": "USD",
    "items": [{ "productId": "product-101", "quantity": 2, "unitPrice": 25 }],
    "createdAt": "2026-08-17T12:00:00Z"
  }
}
```

Aquí se versionan dos cosas, y **no son el mismo concepto**:

- El campo **`version` del sobre (envelope) de EventBridge** describe la
  forma del propio sobre de `PutEvents` (actualmente siempre `"0"`). Lo
  controla AWS, no este proyecto.
- **`detail.version`** es *nuestro* campo, que describe la versión del
  contrato de negocio de `OrderCreated`. Este proyecto lo define y es su
  propietario. Consulta `src/shared/events.ts` y
  `schemas/order-created-v1.json`.

No confundas los dos al leer la documentación de AWS sobre "versiones de
esquema" de EventBridge — esa terminología normalmente se refiere al
sobre, mientras que la preocupación de versionado de este proyecto es la
carga útil `detail`.

## Bus de eventos personalizado vs. el bus predeterminado

Este stack crea su propio `EventBus` (llamado `<stack-name>-orders`) en
lugar de publicar en el bus predeterminado (default) de la cuenta. Razones:

- **Límite de aplicación (application boundary)** — las reglas de este
  dominio no se mezclan con las reglas que otros equipos/servicios
  registran en el bus predeterminado.
- **Propiedad más clara** — cualquiera que audite las reglas de este bus
  sabe que todas pertenecen al dominio de pedidos.
- **Alcance de AWS IAM más sencillo** — el permiso `events:PutEvents` del
  productor está limitado al ARN de este bus específicamente (consulta la
  llamada `grantPutEventsTo` del stack), no a todos los buses de la
  cuenta.
- **Separación de los eventos de servicios de AWS** — el bus
  predeterminado también recibe eventos de muchos servicios de AWS (por
  ejemplo, cambios de estado de Amazon EC2). Un bus dedicado evita
  cualquier riesgo de que un patrón de regla coincida accidentalmente con
  tráfico ajeno.

## Evaluación de reglas y fan-out

Amazon EventBridge es un enrutador, no una cola. Cuando `PutEvents` tiene
éxito, EventBridge evalúa **cada regla del bus de forma independiente**
contra el evento. Cualquier regla cuyo `eventPattern` coincida recibe una
**entrega separada** hacia cada uno de sus destinos. Este proyecto registra
cuatro reglas en `OrdersEventBus`:

```mermaid
flowchart LR
    Producer[Lambda Productora de Pedidos] -->|PutEvents| Bus[OrdersEventBus]
    Bus -->|order-created-to-inventory| Inventory[Lambda de Inventario]
    Bus -->|order-created-to-notification| Notification[Lambda de Notificaciones]
    Bus -->|order-created-to-audit| Audit[Cola SQS de Auditoría]
    Bus -->|high-value-order-created &#40;total &gt;= 100&#41;| HighValue[Cola SQS de Pedidos de Alto Valor]

    Inventory -. entrega fallida .-> InventoryDLQ[DLQ del destino Inventario]
    Notification -. entrega fallida .-> NotificationDLQ[DLQ del destino Notificaciones]
```

Las primeras tres reglas usan el patrón base:

```json
{ "source": ["sample.orders"], "detail-type": ["OrderCreated"] }
```

La cuarta regla (`high-value-order-created`) agrega un filtro numérico de
contenido:

```json
{
  "source": ["sample.orders"],
  "detail-type": ["OrderCreated"],
  "detail": { "total": [{ "numeric": [">=", 100] }] }
}
```

Ese filtrado ocurre **dentro de EventBridge**, evaluado contra el evento
en bruto — el productor no contiene ninguna rama `if (order.total >= 100)`
en ningún lugar. Esta regla y su cola existen únicamente para enseñar el
filtrado basado en contenido; no forman parte del escenario "central" de
tres consumidores que describe el resto de este documento.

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

Las tres flechas que salen de `Bus` son entregas independientes, no una
secuencia de llamadas. EventBridge no espera a que Inventario termine
antes de entregar a Notificaciones. La respuesta `202 Accepted` al cliente
ocurre tan pronto como se confirma `PutEvents` — significa "este hecho
quedó registrado", no "todo el trabajo posterior está completo".

## Aislamiento de fallos

```mermaid
sequenceDiagram
    participant Bus as Amazon EventBridge
    participant Inventory as Lambda de Inventario
    participant Notification as Lambda de Notificaciones
    participant InventoryDLQ as DLQ del destino Inventario

    Bus->>Inventory: OrderCreated
    Inventory-->>Bus: Falla (excepción lanzada)

    Bus->>Notification: OrderCreated
    Notification-->>Bus: Éxito

    Bus->>Inventory: Reintento
    Inventory-->>Bus: Falla

    Bus->>InventoryDLQ: Evento (reintentos agotados)
```

Si envías un pedido con `"simulateFailure": "inventory"`, la Lambda de
Inventario lanza una excepción en cada invocación. EventBridge reintenta
**solo el destino de Inventario** — Notificaciones y la cola de Auditoría
no se ven afectadas, porque la entrega de cada destino es independiente.
Este es el beneficio central que compran arquitecturas de fan-out como
esta: el error o la caída de un consumidor no bloquea ni revierte a los
demás.

## Reintentos y colas de mensajes fallidos (DLQ) de destino

Este stack configura los destinos Lambda de Inventario y Notificaciones con:

- `maximumRetryAttempts`: **2**
- `maximumEventAge`: **1800 segundos (30 minutos)**

Estos son valores pensados para la demostración, no los valores
predeterminados de AWS (AWS usa por defecto 185 reintentos durante 24
horas). Sé preciso sobre lo que realmente ocurre:

1. EventBridge invoca el destino.
2. Si la invocación del destino falla (la Lambda lanza una excepción, o
   devuelve un error en una integración síncrona), EventBridge reintenta
   según la política de reintentos del destino de la regla — hasta 2
   intentos adicionales aquí, y solo mientras el evento tenga menos de 30
   minutos de antigüedad.
3. Una vez agotados los reintentos (o cuando el evento supera esa
   antigüedad), y si ese destino tiene configurada una `deadLetterQueue`,
   EventBridge envía el evento a la DLQ de ese destino.

**Esta es una DLQ de destino de EventBridge, no una DLQ de consumidor de
Amazon SQS.** No hay tiempo de visibilidad (visibility timeout) de SQS, ni
política de redirección (redrive policy), ni ningún consumidor haciendo
polling involucrado en este mecanismo — son los reintentos de entrega de
EventBridge hacia el destino, independientes de cualquier cola. Compáralo
con el patrón clásico de worker de SQS:

```text
DLQ de destino de EventBridge (este proyecto):
  EventBridge --(intento de entrega)--> destino Lambda --(falla, reintentos agotados)--> DLQ de destino

DLQ de worker de SQS (NO es lo que se muestra arriba):
  Productor --> cola SQS --(el consumidor sondea, falla, expira el tiempo de visibilidad, se repite)--> política de redirección (redrive policy) --> DLQ
```

Solo los destinos de Inventario y Notificaciones tienen una DLQ
configurada en este stack. Los destinos SQS de Auditoría y de pedidos de
alto valor no la tienen — que Amazon SQS acepte un mensaje de EventBridge
prácticamente siempre tiene éxito, salvo un problema de permisos o de
limitación de solicitudes (throttling), por lo que una DLQ ahí enseña
menos. Un sistema real podría agregar una de la misma manera.

## Versionado de eventos y evolución del esquema

`detail.version` es actualmente `"1.0"` para todos los eventos que emite
este proyecto. Principios de versionado que sigue este proyecto (y
recomienda):

- **Preferir cambios aditivos.** Agregar un campo opcional nuevo (por
  ejemplo, `salesChannel`) no requiere incrementar la versión — los
  consumidores existentes que no leen ese campo no se ven afectados.
- **Los consumidores deben tolerar campos que no usan.** No falles al
  analizar (parsear) campos desconocidos.
- **No reasignes en silencio el significado de un campo.** Si `total`
  necesita pasar de incluir impuestos a no incluirlos, eso es un cambio
  disruptivo (breaking change) aunque el tipo del campo no cambie.
- **Los cambios disruptivos pueden justificar una nueva versión**
  (`"2.0"`), publicada potencialmente como un nuevo `detail-type` (por
  ejemplo, `OrderCreatedV2`) para que los consumidores antiguos y nuevos
  puedan coexistir durante una migración.
- **Productores y consumidores deben acordar un contrato estable.** El
  archivo `schemas/order-created-v1.json` de este repositorio es ese
  acuerdo, por escrito.

Ejemplo de evolución aditiva:

```jsonc
// v1.0, tal como se publica
{ "version": "1.0", "orderId": "...", "total": 75 }

// sigue siendo v1.0 — aditivo, sin romper compatibilidad
{ "version": "1.0", "orderId": "...", "total": 75, "salesChannel": "web" }

// v2.0 — un cambio genuinamente disruptivo justificaría esto
{ "version": "2.0", "orderId": "...", /* forma distinta */ }
```

Este proyecto **no** implementa ningún framework de migración,
transformador, ni mecanismo de escritura dual — eso sería sobreingeniería
para un ejemplo educativo. Lo importante es el principio, no las
herramientas.

## Esquemas de eventos y el Schema Registry

`schemas/order-created-v1.json` es un JSON Schema escrito a mano (borrador
2020-12) que describe la carga útil `detail` de `OrderCreated`. Existe para:

- documentar el contrato en una forma legible por máquinas,
- darle a los equipos productores y consumidores algo concreto sobre lo cual ponerse de acuerdo,
- facilitar agregar en el futuro herramientas de generación de código o validación.

**Este proyecto no aprovisiona un Schema Registry de Amazon EventBridge ni
un recurso de esquema descubierto/registrado.** En un sistema de
producción, el Schema Registry integrado de EventBridge puede *descubrir*
esquemas a partir del tráfico real de un bus, o puedes registrar esquemas
de forma explícita, generar enlaces (bindings) fuertemente tipados para
productores y consumidores, y explorar los esquemas en la consola. Ese
sería un siguiente paso razonable para este proyecto, pero se dejó fuera
deliberadamente para evitar agregar infraestructura que no mejora de forma
sustancial una primera lectura de la arquitectura. Si habilitas tú mismo el
descubrimiento de esquemas en `OrdersEventBus`, verás que detecta
automáticamente la forma de `OrderCreated`.

## Propiedad de los eventos: eventos vs. comandos

`OrderCreated` es un **evento de dominio**, propiedad del lado del sistema
que produce los pedidos. Debe modelarse en función de lo que realmente
ocurrió, no en función de las necesidades internas de un consumidor en
particular.

- **Evento** (`OrderCreated`): "Esto ocurrió." Tiempo pasado, una
  declaración de hecho, sin expectativa de una respuesta específica.
- **Comando** (por ejemplo, un hipotético `SendOrderConfirmationEmail`):
  "Por favor, haz esto." Dirigido a un manejador (handler) específico, con
  una acción esperada.

Este proyecto solo publica eventos. Notificaciones e Inventario deciden
*por sí mismos* si reaccionar a `OrderCreated` y cómo hacerlo — el
productor nunca les emite un comando.

## Orquestación vs. coreografía

- **Orquestación**: un coordinador llama explícitamente a cada
  participante y controla la secuencia (`Coordinador -> Inventario ->
  Pago -> Notificaciones`). AWS Step Functions es la herramienta natural
  de AWS para esto.
- **Coreografía** (lo que demuestra este proyecto): no hay coordinador.
  Cada consumidor reacciona de forma independiente a `OrderCreated`; el
  productor no tiene idea de quién está escuchando.

El beneficio de la coreografía es exactamente el acoplamiento débil que
este proyecto busca enseñar: los consumidores nuevos pueden suscribirse
sin que nadie toque al productor. Su costo es que no existe un solo lugar
donde ver "todo el flujo de trabajo" — tienes que revisar todas las reglas
para reconstruir qué ocurre después de crear un pedido. Para un puñado de
reacciones independientes como estas, esa contrapartida favorece a la
coreografía; para un proceso con muchos pasos ordenados y acciones
compensatorias, la orquestación suele ser más fácil de razonar.

## Alternativas arquitectónicas consideradas

Consulta las secciones "EventBridge vs. invocación directa de Lambda" y
"EventBridge vs. SQS" del README para una comparación detallada. En resumen:

- **La invocación directa de Lambda** es más simple cuando un productor
  llama intencionalmente a una operación específica y conocida, y el
  acoplamiento fuerte es aceptable.
- **Amazon SQS** es la herramienta correcta cuando la preocupación central
  es *quién procesa este trabajo* — buffering duradero, contrapresión
  (backpressure), un solo grupo de workers.
- **Amazon SNS** encaja en fan-out simple de publicación/suscripción,
  especialmente para patrones de notificación, sin el filtrado por
  contenido más rico de EventBridge.
- **Amazon EventBridge** encaja cuando muchas partes independientes
  necesitan reaccionar a un hecho de dominio y el enrutamiento debe ser
  declarativo.
- **AWS Step Functions** encaja cuando quieres orquestación en lugar de
  coreografía.
- **Amazon EventBridge Pipes** vale la pena conocerlo para integraciones
  punto a punto (por ejemplo, DynamoDB Streams -> filtrar -> enriquecer ->
  destino) donde puede reemplazar Lambdas de "pegamento" personalizadas —
  no se usa en este ejemplo.

Ninguna de estas alternativas está implementada en paralelo aquí; el
ejemplo se compromete con una sola arquitectura (coreografía con
EventBridge) para que se mantenga fácil de seguir.

## Qué necesitaría cambiar para producción

Consulta la sección "¿Qué cambiaría para producción?" del README — este
documento se detiene intencionalmente en explicar el ejemplo tal como está
construido.
