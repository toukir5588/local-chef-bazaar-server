require("dotenv").config();
const express = require("express");
const cors = require("cors");
const { MongoClient, ServerApiVersion, ObjectId } = require("mongodb");
const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);
const admin = require("firebase-admin");
const port = process.env.PORT || 3000;

const decoded = Buffer.from(process.env.FB_SERVICE_KEY, "base64").toString(
  "utf-8"
);
const serviceAccount = JSON.parse(decoded);

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
});

const app = express();

// middleware
app.use(
  cors({
    origin: [process.env.CLIENT_DOMAIN],
    credentials: true,
    optionSuccessStatus: 200,
  })
);
app.use(express.json());

// jwt middlewares
const verifyJWT = async (req, res, next) => {
  const token = req?.headers?.authorization?.split(" ")[1];
  if (!token) return res.status(401).send({ message: "Unauthorized Access!" });
  try {
    const decoded = await admin.auth().verifyIdToken(token);
    req.tokenEmail = decoded.email;
    next();
  } catch (err) {
    return res.status(401).send({ message: "Unauthorized Access!", err });
  }
};

// Create a MongoClient with a MongoClientOptions object to set the Stable API version
const client = new MongoClient(process.env.MONGODB_URI, {
  serverApi: {
    version: ServerApiVersion.v1,
    strict: true,
    deprecationErrors: true,
  },
});

async function run() {
  try {
    const db = client.db("local-chef-bazaar-DB");
    const mealsCollection = db.collection("meals");
    const ordersCollection = db.collection("orders");
    const usersCollection = db.collection("users");
    const favoritesCollection = db.collection("favorites");
    const reviewsCollection = db.collection("reviews");
    const chefRequestsCollection = db.collection("chefRequests");

    // role middlewares
    const verifyADMIN = async (req, res, next) => {
      const email = req.tokenEmail;
      const user = await usersCollection.findOne({ email });
      if (user?.role !== "admin")
        return res
          .status(403)
          .send({ message: "Admin only Actions!", role: user?.role });
      next();
    };

    const verifyCHEF = async (req, res, next) => {
      const email = req.tokenEmail;
      const user = await usersCollection.findOne({ email });
      if (user?.role !== "chef")
        return res
          .status(403)
          .send({ message: "chef only Actions!", role: user?.role });
      next();
    };

    // Save a meal data in db
    app.post("/meals", verifyJWT, verifyCHEF, async (req, res) => {
      const mealData = req.body;
      const result = await mealsCollection.insertOne(mealData);
      res.send(result);
    });

    // get latest meals from db
    app.get("/latest-meals", async (req, res) => {
      const cursor = mealsCollection.find().sort({ createdAt: -1 }).limit(6);
      const result = await cursor.toArray();
      res.send(result);
    });

    // get all meals from db
    app.get("/meals", async (req, res) => {
      const result = await mealsCollection.find().toArray();
      res.send(result);
    });

    app.get("/reviews", async (req, res) => {
      const result = await reviewsCollection.find().toArray();
      res.send(result);
    });

    // get single meal by id
    app.get("/meal/:id", async (req, res) => {
      const id = req.params.id;
      const result = await mealsCollection.findOne({ _id: new ObjectId(id) });
      res.send(result);
    });

    // Payment endpoints
    app.post("/create-checkout-session", async (req, res) => {
      const paymentInfo = req.body;
      const session = await stripe.checkout.sessions.create({
        line_items: [
          {
            price_data: {
              currency: "usd",
              product_data: {
                name: paymentInfo?.name,
                description: paymentInfo?.description,
                images: [paymentInfo.foodImage],
              },
              unit_amount: paymentInfo?.price * 100,
            },
            quantity: paymentInfo?.quantity,
          },
        ],
        customer_email: paymentInfo?.customer?.email,
        mode: "payment",
        metadata: {
          mealId: paymentInfo?.mealId,
          customer: paymentInfo?.customer.email,
          quantity: paymentInfo?.quantity,
          receiverRegion: paymentInfo?.customer?.deliveryData.receiverRegion,
          receiverDistrict:
            paymentInfo?.customer?.deliveryData.receiverDistrict,
          receiverCoveredArea:
            paymentInfo?.customer?.deliveryData.receiverCoveredArea,
          receiverAddress: paymentInfo?.customer?.deliveryData.receiverAddress,
        },
        success_url: `${process.env.CLIENT_DOMAIN}/payment-success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${process.env.CLIENT_DOMAIN}/meal/${paymentInfo?.mealId}`,
      });
      res.send({ url: session.url });
    });

    app.post("/payment-success", async (req, res) => {
      const { sessionId } = req.body;
      const session = await stripe.checkout.sessions.retrieve(sessionId);
      const meal = await mealsCollection.findOne({
        _id: new ObjectId(session.metadata.mealId),
      });
      const order = await ordersCollection.findOne({
        transactionId: session.payment_intent,
      });

      if (session.status === "complete" && meal && !order) {
        const orderInfo = {
          mealId: session.metadata.mealId,
          transactionId: session.payment_intent,
          customer: session.metadata.customer,
          quantity: session.metadata.quantity,
          addressData: {
            receiverRegion: session.metadata.receiverRegion,
            receiverDistrict: session.metadata.receiverDistrict,
            receiverCoveredArea: session.metadata.receiverCoveredArea,
            receiverAddress: session.metadata.receiverAddress,
          },
          status: "pending",
          chefId: meal.chefId,
          mealName: meal.foodName,
          chefEmail: meal.userEmail || meal.chefEmail,
          category: meal.category,
          price: session.amount_total / 100,
          image: meal?.foodImage,
        };
        const result = await ordersCollection.insertOne(orderInfo);
        await mealsCollection.updateOne(
          { _id: new ObjectId(session.metadata.mealId) },
          { $inc: { quantity: -1 } }
        );
        return res.send({
          transactionId: session.payment_intent,
          orderId: result.insertedId,
        });
      }
      res.send({
        transactionId: session.payment_intent,
        orderId: order?._id,
      });
    });

    // get all orders for a customer by email
    app.get("/my-orders", verifyJWT, async (req, res) => {
      const result = await ordersCollection
        .find({ customer: req.tokenEmail })
        .toArray();
      res.send(result);
    });

    // --- Favorites Collection Routes ---
    app.post("/favorites", verifyJWT, async (req, res) => {
      const favoriteData = req.body;
      const query = {
        mealId: favoriteData.mealId,
        userEmail: favoriteData.userEmail,
      };
      const alreadyExists = await favoritesCollection.findOne(query);
      if (alreadyExists)
        return res.status(409).send({ message: "Already in favorites!" });
      const result = await favoritesCollection.insertOne(favoriteData);
      res.send(result);
    });

    app.get("/favorites/:email", verifyJWT, async (req, res) => {
      const email = req.params.email;
      const result = await favoritesCollection
        .find({ userEmail: email })
        .toArray();
      res.send(result);
    });

    app.delete("/favorite/:id", verifyJWT, async (req, res) => {
      const id = req.params.id;
      const result = await favoritesCollection.deleteOne({
        _id: new ObjectId(id),
      });
      res.send(result);
    });

    // --- Reviews Collection Routes ---
    app.post("/reviews", verifyJWT, async (req, res) => {
      const review = req.body;
      const result = await reviewsCollection.insertOne(review);
      res.send(result);
    });

    app.get("/all-reviews", async (req, res) => {
      const result = await reviewsCollection.find().toArray();
      res.send(result);
    });

    // get all orders for a chef by email
    app.get(
      "/manage-orders/:email",
      verifyJWT,
      verifyCHEF,
      async (req, res) => {
        const email = req.params.email;
        if (email !== req.tokenEmail)
          return res.status(403).send({ message: "Forbidden Access" });
        const result = await ordersCollection
          .find({ chefEmail: email })
          .toArray();
        res.send(result);
      }
    );

    // update order status
    app.patch("/update-status/:id", verifyJWT, verifyCHEF, async (req, res) => {
      const id = req.params.id;
      const { status } = req.body;
      const result = await ordersCollection.updateOne(
        { _id: new ObjectId(id) },
        { $set: { status } }
      );
      res.send(result);
    });

    // --- Chef Inventory Routes (Unique Naming) ---

    // Get chef inventory meals
    app.get(
      "/chef-inventory/:email",
      verifyJWT,
      verifyCHEF,
      async (req, res) => {
        const email = req.params.email;
        if (email !== req.tokenEmail)
          return res.status(403).send({ message: "Forbidden Access" });
        const result = await mealsCollection
          .find({ userEmail: email })
          .toArray();
        res.send(result);
      }
    );

    // Remove a meal from db
    app.delete("/remove-meal/:id", verifyJWT, verifyCHEF, async (req, res) => {
      const id = req.params.id;
      const result = await mealsCollection.deleteOne({
        _id: new ObjectId(id),
        userEmail: req.tokenEmail,
      });
      res.send(result);
    });

    // Modify a meal in db
    app.patch("/modify-meal/:id", verifyJWT, verifyCHEF, async (req, res) => {
      const id = req.params.id;
      const updatedData = req.body;
      const result = await mealsCollection.updateOne(
        { _id: new ObjectId(id), userEmail: req.tokenEmail },
        {
          $set: {
            foodName: updatedData.foodName,
            price: updatedData.price,
            ingredients: updatedData.ingredients,
            estimatedDeliveryTime: updatedData.estimatedDeliveryTime,
            foodImage: updatedData.foodImage,
          },
        }
      );
      res.send(result);
    });

    // save or update a user in db
    app.post("/user", async (req, res) => {
      const userData = req.body;
      const query = { email: userData.email };
      const alreadyExists = await usersCollection.findOne(query);
      if (alreadyExists) {
        const result = await usersCollection.updateOne(query, {
          $set: { last_loggedIn: new Date().toISOString() },
        });
        return res.send(result);
      }
      userData.created_at = new Date().toISOString();
      userData.last_loggedIn = new Date().toISOString();
      userData.role = "customer";
      const result = await usersCollection.insertOne(userData);
      res.send(result);
    });

    // get user by email
    app.get("/users/:email", verifyJWT, async (req, res) => {
      const result = await usersCollection.findOne({ email: req.params.email });
      res.send(result);
    });

    // get a user's role
    app.get("/user/role", verifyJWT, async (req, res) => {
      const result = await usersCollection.findOne({ email: req.tokenEmail });
      res.send({ role: result?.role, chefId: result?.chefId || null });
    });

    // save become-chef request
    app.post("/become-chef", verifyJWT, async (req, res) => {
      const requestData = req.body;
      const email = req.tokenEmail;
      const alreadyExists = await chefRequestsCollection.findOne({
        userEmail: email,
      });
      if (alreadyExists)
        return res.status(409).send({ message: "Request already pending." });
      const finalRequest = {
        userName: requestData.userName,
        userEmail: email,
        requestType: "chef",
        requestStatus: "pending",
        requestTime: new Date().toISOString(),
      };
      const result = await chefRequestsCollection.insertOne(finalRequest);
      res.send(result);
    });

    // get all chef requests for admin
    app.get("/chef-requests", verifyJWT, verifyADMIN, async (req, res) => {
      const result = await chefRequestsCollection.find().toArray();
      res.send(result);
    });

    // Cancel or Reject a chef request
    app.delete(
      "/cancel-request/:email",
      verifyJWT,
      verifyADMIN,
      async (req, res) => {
        const result = await chefRequestsCollection.deleteOne({
          userEmail: req.params.email,
        });
        res.send(result);
      }
    );

    // get all users for admin
    app.get("/users", verifyJWT, verifyADMIN, async (req, res) => {
      const result = await usersCollection
        .find({ email: { $ne: req.tokenEmail } })
        .toArray();
      res.send(result);
    });

    // update a user's role
    app.patch("/update-role", verifyJWT, verifyADMIN, async (req, res) => {
      const { email, role } = req.body;
      const user = await usersCollection.findOne({ email });
      let updateDoc = { $set: { role } };
      if (role === "chef" && !user.chefId) {
        const chefCount = await usersCollection.countDocuments({
          chefId: { $exists: true },
        });
        updateDoc.$set.chefId = chefCount + 1;
      }
      const result = await usersCollection.updateOne({ email }, updateDoc);
      res.send(result);
    });

    // Get admin statistics (Unique naming)
    app.get("/admin-stats", verifyJWT, verifyADMIN, async (req, res) => {
      const users = await usersCollection.estimatedDocumentCount();
      const meals = await mealsCollection.estimatedDocumentCount();
      const orders = await ordersCollection.find().toArray();

      //  Total Payment Amount (Sum of all prices in orders)
      const totalRevenue = orders.reduce(
        (sum, order) => sum + (order.price || 0),
        0
      );

      //  Orders Pending
      const pendingOrders = orders.filter(
        (order) => order.status === "pending"
      ).length;

      //  Orders Delivered
      const deliveredOrders = orders.filter(
        (order) => order.status === "delivered"
      ).length;

      res.send({
        users,
        meals,
        totalRevenue,
        pendingOrders,
        deliveredOrders,
        totalOrders: orders.length,
      });
    });

    // Send a ping to confirm a successful connection
    await client.db("admin").command({ ping: 1 });
    console.log(
      "Pinged your deployment. You successfully connected to MongoDB!"
    );
  } finally {
  }
}
run().catch(console.dir);

app.get("/", (req, res) => {
  res.send("Hello from Server..");
});

app.listen(port, () => {
  console.log(`Server is running on port ${port}`);
});
