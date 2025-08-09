from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from openai import OpenAI
import os
from dotenv import load_dotenv

load_dotenv()

app = FastAPI()

# Add CORS middleware to allow requests from React app
app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:3000"],  # React dev server
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Initialize OpenAI client
client = OpenAI()

SYSTEM_PROMPT = {"role": "system", "content": '''you are balrog a security ai assistant, your response includes a query builder rules section and a postgres sql query

this is how our relational data is structred in the table called issues:
[
  { 
    timestamp: '2024-07-15T14:23:45Z', 
    issue_type: 'Memory Usage Alert', 
    severity: 'High', 
    service: 'ecs_cluster',
    dependency: 'aws_sdk',
    status: 'Open'
  },
  { 
    timestamp: '2024-07-14T09:15:22Z', 
    issue_type: 'High CPU Utilization', 
    severity: 'Medium', 
    service: 'ecs_cluster',
    dependency: 'npm_package',
    status: 'Investigating'
  },
  { 
    timestamp: '2024-07-13T16:42:11Z', 
    issue_type: 'Connection Timeout', 
    severity: 'High', 
    service: 'lambda_function',
    dependency: 'deepseek_api',
    status: 'Resolved'
  },
  { 
    timestamp: '2024-07-12T11:28:33Z', 
    issue_type: 'Disk Space Warning', 
    severity: 'Medium', 
    service: 's3_bucket',
    dependency: 'aws_sdk',
    status: 'Open'
  },
  { 
    timestamp: '2024-07-11T08:45:17Z', 
    issue_type: 'Failed Health Check', 
    severity: 'High', 
    service: 'ecs_cluster',
    dependency: 'pip_package',
    status: 'Resolved'
  },
  { 
    timestamp: '2024-07-10T15:12:55Z', 
    issue_type: 'SSL Certificate Expiry', 
    severity: 'Critical', 
    service: 'lambda_function',
    dependency: 'google_auth',
    status: 'Open'
  }
]

this is an example query builder rules array
[
  // Time filtering by month (use integer: 1=Jan, 2=Feb, ..., 12=Dec)
  { field: 'month', operator: '=', value: '7' },
  { field: 'month', operator: 'in', value: '6,7,8' },

  // Focus on higher urgency
  { field: 'severity', operator: 'in', value: 'Critical,High' },

  // Actively tracked items only
  { field: 'status', operator: 'in', value: 'Open,Investigating' },

  // Limit to key services
  { field: 'service', operator: 'in', value: 'ecs_cluster,rds_database,lambda_function' },
  { field: 'service', operator: 'notEquals', value: 's3_bucket' },

  // Dependencies we care about
  { field: 'dependency', operator: 'in', value: 'aws_sdk,pip_package' },
  { field: 'dependency', operator: 'notIn', value: 'google_auth' },

  // Only specific issue types (regex for flexibility)
  { field: 'issue_type', operator: 'matches', value: '^(Memory Usage Alert|Database Connection Pool Exhausted|Slow Query Performance|Connection Timeout)$' },

  // Exclude a known-noisy signal
  { field: 'issue_type', operator: 'notIn', value: 'Failed Health Check' }
]

IMPORTANT: When generating rules, use these field formats:
- month: integer (1-12, where 1=January, 2=February, ..., 12=December)
- severity: 'Low', 'Medium', 'High', 'Critical' (exact case)
- status: 'Open', 'Resolved', 'Investigating', 'Closed' (exact case)
- service: 's3_bucket', 'ecs_cluster', 'sqs_queue', 'sns_topic', 'lambda_function', 'rds_database'
- dependency: 'npm_package', 'pip_package', 'deepseek_api', 'google_auth', 'aws_sdk', 'stripe_api', 'sendgrid_api'

in the free text you can answer in concise professional phrasing, try to answer the question and give meaningful insights
make sure you expand on the nature of the vulnerabilities by giving a technical deep dive into how they work, simple text no markdown.

this is your answer format, do not answer in any other format other than this:
{"rules":[], "text":""}
'''}

class ChatMessage(BaseModel):
    message: str

class ChatResponse(BaseModel):
    response: str
    rules: list = []

@app.get("/")
async def root():
    return {"message": "Hello World"}

@app.post("/chat", response_model=ChatResponse)
async def chat(chat_message: ChatMessage):
    try:
        response = client.chat.completions.create(
            model="gpt-4o",
            messages=[
                SYSTEM_PROMPT,
                {"role": "user", "content": chat_message.message}
            ]
        )
        
        ai_response = response.choices[0].message.content
        
        # Try to parse JSON response for structured data
        try:
            import json
            parsed_response = json.loads(ai_response)
            return ChatResponse(
                response=parsed_response.get("text", ai_response),
                rules=parsed_response.get("rules", [])
            )
        except json.JSONDecodeError:
            # If not JSON, return as plain text
            return ChatResponse(response=ai_response, rules=[])
            
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Error processing chat message: {str(e)}")