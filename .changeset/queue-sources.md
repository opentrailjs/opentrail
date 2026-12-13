---
"opentrail": minor
---

Add `opentrail/kafka` and `opentrail/rabbitmq`. `kafkaProducer` and `rabbitPublisher` add the signed `opentrail-context` header to every message, and `kafkaSource` and `rabbitSource` check it in the consumer, so a worker's events show the person who started the work and share the API call's trace id. They work with KafkaJS, Confluent's KafkaJS-compatible client and amqplib, and Opentrail depends on none of them. `rabbitSource` can ack each message, or nack it without requeue when the handler fails.
