import "dotenv/config";
import express from "express";
import cors from "cors";
import { z } from "zod";
import { GoogleGenAI, Type } from "@google/genai";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const app = express();
app.use(express.json());
app.use(cors({ origin: true }));

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const modelName = process.env.GEMINI_MODEL || "gemini-2.5-flash";

function createSalesforceMcpServer() {
  const mcpServer = new McpServer({
    name: "salesforce-apex-mcp",
    version: "1.0.0",
  });

  mcpServer.tool(
    "sf_count_and_query_records",
    "Count and list Salesforce records using a structured query (no raw SOQL).",
    {
      objectApiName: z.enum(["Opportunity", "Account", "Contact", "Lead", "Case"]),
      fields: z.array(z.string()).min(1).max(10),
      filters: z
        .array(
          z.object({
            field: z.string(),
            operator: z.enum(["=", "!=", ">", ">=", "<", "<=", "IN", "LIKE"]),
            value: z.union([z.string(), z.number(), z.boolean(), z.array(z.any())]),
          })
        )
        .optional(),
      logic: z.enum(["AND", "OR"]).optional(),
      orderBy: z
        .object({
          field: z.string(),
          direction: z.enum(["ASC", "DESC"]),
        })
        .optional(),
      limit: z.number().int().min(1).max(50).optional(),
    },
    async (args) => {
      const sfUrl = `${process.env.SF_INSTANCE_URL}/services/apexrest/mcp/query`;

      const sfRes = await fetch(sfUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${process.env.SF_ACCESS_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(args),
      });

      const data = await sfRes.json();

      if (!sfRes.ok) {
        return {
          isError: true,
          content: [{ type: "text", text: `Apex error: ${data.error || sfRes.status}` }],
        };
      }

      return {
        content: [{ type: "text", text: JSON.stringify(data) }],
      };
    }
  );

  return mcpServer;
}

async function getMcpClient() {
  const server = createSalesforceMcpServer();
  const client = new Client({ name: "home-page-chat-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await server.connect(serverTransport);
  await client.connect(clientTransport);

  return client;
}

function mapJsonSchemaToGemini(schema) {
  if (!schema || typeof schema !== "object") return undefined;

  if (Array.isArray(schema.anyOf)) {
    const nonNull = schema.anyOf.find((s) => s.type !== "null") || schema.anyOf[0];
    return mapJsonSchemaToGemini(nonNull);
  }

  const out = { description: schema.description };

  switch (schema.type) {
    case "object":
      out.type = Type.OBJECT;
      if (schema.properties) {
        out.properties = {};
        for (const [key, val] of Object.entries(schema.properties)) {
          out.properties[key] = mapJsonSchemaToGemini(val);
        }
      }
      if (Array.isArray(schema.required)) {
        out.required = schema.required;
      }
      break;
    case "array":
      out.type = Type.ARRAY;
      if (schema.items) {
        out.items = mapJsonSchemaToGemini(schema.items);
      }
      break;
    case "integer":
      out.type = Type.INTEGER;
      break;
    case "number":
      out.type = Type.NUMBER;
      break;
    case "boolean":
      out.type = Type.BOOLEAN;
      break;
    default:
      out.type = Type.STRING;
      if (Array.isArray(schema.enum)) {
        out.enum = schema.enum;
      }
      break;
  }

  return out;
}

function buildGeminiDeclarations(mcpTools) {
  return [
    {
      functionDeclarations: mcpTools.tools.map((t) => ({
        name: t.name,
        description: t.description,
        parameters: mapJsonSchemaToGemini(t.inputSchema),
      })),
    },
  ];
}

app.post("/api/chat", async (req, res) => {
  try {
    const { message } = req.body;
    if (!message || typeof message !== "string") {
      return res.status(400).json({ error: "Missing 'message' string." });
    }

    const mcpClient = await getMcpClient();
    const mcpTools = await mcpClient.listTools();
    const geminiTools = buildGeminiDeclarations(mcpTools);

    const systemInstruction =
      "You are a Salesforce assistant. Use sf_count_and_query_records to answer record count and list questions. Always state the exact totalCount first, then list the returned records clearly.";

    const contents = [{ role: "user", parts: [{ text: message }] }];

    const firstResponse = await ai.models.generateContent({
      model: modelName,
      contents,
      config: {
        systemInstruction,
        tools: geminiTools,
      },
    });

    const functionCalls = firstResponse.functionCalls || [];

    if (functionCalls.length > 0) {
      contents.push(firstResponse.candidates[0].content);

      const responseParts = [];
      for (const call of functionCalls) {
        const toolResult = await mcpClient.callTool({
          name: call.name,
          arguments: call.args || {},
        });

        const toolText = toolResult.content?.map((c) => c.text).join("\n") || "{}";

        responseParts.push({
          functionResponse: {
            name: call.name,
            response: { output: JSON.parse(toolText) },
          },
        });
      }

      contents.push({ role: "user", parts: responseParts });

      const finalResponse = await ai.models.generateContent({
        model: modelName,
        contents,
        config: {
          systemInstruction,
          tools: geminiTools,
        },
      });

      return res.json({ reply: finalResponse.text });
    }

    return res.json({ reply: firstResponse.text });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: err.message });
  }
});

app.listen(process.env.PORT || 3001, () => {
  console.log(`Gemini + MCP Salesforce chat server running on port ${process.env.PORT || 3001}`);
});
